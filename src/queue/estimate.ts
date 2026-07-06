import { stats } from './stats.js';
import type { ResourceType, Task } from './types.js';

/** Multiplier applied to the estimate before declaring a task overdue. */
const TIMEOUT_FACTOR = 2;

/** Hard floor for the watchdog deadline per type — even a tiny estimate gets at
 *  least this much grace before we suspect a hang. */
const TIMEOUT_FLOOR_MS: Record<ResourceType, number> = {
  text: 60_000,
  image: 120_000,
  audio: 240_000,
  video: 900_000,
  model3d: 1_200_000,
};

/** Slack added on top of estimate*factor (covers ComfyUI cold model loads). */
const TIMEOUT_BUFFER_MS: Record<ResourceType, number> = {
  text: 30_000,
  image: 60_000,
  audio: 90_000,
  video: 180_000,
  model3d: 240_000,
};

/** Learned (or default) run-duration estimate for a task. */
export function estimateTask(task: Pick<Task, 'kind' | 'resourceType' | 'meta'>): {
  ms: number;
  source: 'stats' | 'default';
} {
  const e = stats.estimate({ kind: task.kind, resourceType: task.resourceType, meta: task.meta });
  return { ms: e.ms, source: e.source };
}

/** Watchdog timeout (ms) — estimate*factor + 3·std + type buffer, floored by
 *  type. Generous on purpose: it only fires to verify a *suspected* hang, never
 *  to kill a healthy slow run blindly. */
export function timeoutMsFor(task: Pick<Task, 'kind' | 'resourceType' | 'meta' | 'estimateMs'>): number {
  const est = task.estimateMs ?? estimateTask(task).ms;
  const std = stats.stdDev({ kind: task.kind, meta: task.meta }) ?? 0;
  const rt = task.resourceType;
  const dynamic = est * TIMEOUT_FACTOR + 3 * std + (TIMEOUT_BUFFER_MS[rt] ?? TIMEOUT_BUFFER_MS.image);
  return Math.max(TIMEOUT_FLOOR_MS[rt] ?? TIMEOUT_FLOOR_MS.image, Math.round(dynamic));
}

/** A fresh watchdog deadline (ISO) measured from now. */
export function deadlineFromNow(task: Pick<Task, 'kind' | 'resourceType' | 'meta' | 'estimateMs'>): string {
  return new Date(Date.now() + timeoutMsFor(task)).toISOString();
}

export interface QueuedEta {
  id: string;
  position: number;
  estDurationMs: number;
  /** Estimated wait until this task starts running. */
  estStartInMs: number;
}

export interface QueueEta {
  activeRemainingMs: number;
  queued: QueuedEta[];
  totalEtaMs: number;
}

/** Compute wait-time estimates across the queue: remaining of the active task
 *  plus the cumulative estimates of everything ahead (FIFO order). */
export function queueEta(tasks: Task[], now = Date.now()): QueueEta {
  const active = tasks.find((t) => t.status === 'running' || t.status === 'paused');
  let activeRemainingMs = 0;
  if (active) {
    const est = active.estimateMs ?? estimateTask(active).ms;
    const elapsed = active.startedAt ? Math.max(0, now - Date.parse(active.startedAt)) : 0;
    activeRemainingMs = Math.max(0, est - elapsed);
  }

  let cumulative = activeRemainingMs;
  const queued: QueuedEta[] = [];
  const pending = tasks.filter((t) => t.status === 'queued');
  pending.forEach((t, i) => {
    const est = t.estimateMs ?? estimateTask(t).ms;
    queued.push({ id: t.id, position: i + 1, estDurationMs: est, estStartInMs: cumulative });
    cumulative += est;
  });

  return { activeRemainingMs, queued, totalEtaMs: cumulative };
}
