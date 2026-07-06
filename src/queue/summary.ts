import { queue } from './store.js';
import { queueEta } from './estimate.js';
import { TERMINAL_STATUSES } from './types.js';
import type { Task, TaskStatus } from './types.js';

/** Duration of a finished task, if we can compute it. */
function durationOf(t: Task): number | undefined {
  if (!t.startedAt || !t.finishedAt) return undefined;
  return Date.parse(t.finishedAt) - Date.parse(t.startedAt);
}

/** The human-readable queue snapshot behind "что сейчас в очереди?" — shared by
 *  the HTTP GET /api/queue route and the MCP `queue_status` tool. */
export function queueSummary(): {
  active: unknown;
  queued: unknown[];
  recent: unknown[];
  counts: Record<TaskStatus, number>;
  totalEtaMs: number;
} {
  const list = queue.list();
  const eta = queueEta(list);
  const etaById = new Map(eta.queued.map((q) => [q.id, q]));

  const active = list.find((t) => t.status === 'running' || t.status === 'paused');
  const queued = list
    .filter((t) => t.status === 'queued')
    .map((t, i) => {
      const e = etaById.get(t.id);
      return {
        id: t.id,
        label: t.label,
        resourceType: t.resourceType,
        kind: t.kind,
        position: i + 1,
        retryCount: t.retryCount,
        estDurationMs: e?.estDurationMs,
        estStartInMs: e?.estStartInMs,
      };
    });
  const recent = list
    .filter((t) => TERMINAL_STATUSES.has(t.status))
    .sort(
      (a, b) => Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt),
    )
    .slice(0, 10)
    .map((t) => ({
      id: t.id,
      label: t.label,
      resourceType: t.resourceType,
      kind: t.kind,
      status: t.status,
      retryCount: t.retryCount,
      durationMs: durationOf(t),
      finishedAt: t.finishedAt,
      error: t.error?.message,
    }));

  const counts: Record<TaskStatus, number> = {
    queued: 0, running: 0, paused: 0, done: 0, error: 0, cancelled: 0,
  };
  for (const t of list) counts[t.status]++;

  return {
    active: active
      ? {
          id: active.id,
          label: active.label,
          resourceType: active.resourceType,
          kind: active.kind,
          status: active.status,
          phase: active.progress?.phase,
          pct: active.progress?.pct,
          startedAt: active.startedAt,
          retryCount: active.retryCount,
          estimateMs: active.estimateMs,
          etaRemainingMs: eta.activeRemainingMs,
        }
      : null,
    queued,
    recent,
    counts,
    totalEtaMs: eta.totalEtaMs,
  };
}
