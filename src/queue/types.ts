import type { ProcessManifest } from '../process/manifest.js';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'done'
  | 'error'
  | 'cancelled';

/** How to rebuild the pipeline a task runs on.
 *
 *  `kind` alone is not enough: pipelines live in an in-memory registry and on
 *  boot only GLOBAL processes are rediscovered. A task submitted by
 *  `processPath` or an inline manifest gets requeued into a kind nobody
 *  registered, and dies with "unknown pipeline kind". Persisting the origin lets
 *  the station re-register it before the queue starts draining. */
export interface TaskOrigin {
  source: 'global' | 'local' | 'inline';
  /** global: the manifest id — discovery re-registers it on its own. */
  processId?: string;
  /** local: absolute path to process.json, re-read from disk. */
  processPath?: string;
  /** inline: the manifest itself (it was validated when first submitted). */
  manifest?: ProcessManifest;
  /** Base dir that relative workflow filenames resolve against. */
  processDir?: string;
}

/** Resource class a task produces — drives time estimates, timeouts and the
 *  queue summary. Mirrors the manifest `output` enum. */
export type ResourceType = 'image' | 'video' | 'model3d' | 'audio' | 'text';

/** How many times a failed/hung task is re-queued before we give up. */
export const MAX_RETRIES = 3;

export interface TaskProgress {
  phase: string;
  pct: number;
  nodes?: { finished: number; total: number };
  nodeProgress?: { node?: string; value?: number; max?: number };
  message?: string;
}

/** One status transition with the wall-clock time it happened — lets agents
 *  reason about how long a task has sat in each state. */
export interface TaskStatusEvent {
  status: TaskStatus;
  at: string;
}

/** Light, stats-relevant facts pulled out of the task input (no prompt text —
 *  just what affects duration). */
export interface TaskMeta {
  model?: string;
  width?: number;
  height?: number;
  frames?: number;
}

export interface Task {
  id: string;
  kind: string;
  status: TaskStatus;
  /** Human-readable name of what's being generated (shown in the queue view). */
  label?: string;
  /** What the task produces — for estimates, timeouts and the summary. */
  resourceType: ResourceType;
  /** Light input facts used for stats bucketing + the queue view. */
  meta?: TaskMeta;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** Timestamped log of every status change (newest appended last). */
  statusHistory: TaskStatusEvent[];
  /** How many times this task has been re-queued after a failure/hang. */
  retryCount: number;
  /** Estimated run duration (ms) computed at enqueue from learned stats. */
  estimateMs?: number;
  estimateSource?: 'stats' | 'default';
  /** Watchdog deadline (ISO) for the active task — past this we verify it in
   *  ComfyUI before declaring it hung. */
  deadlineAt?: string;
  input: unknown;
  conflictKey?: string;
  /** How to re-register this task's pipeline after a restart. */
  origin?: TaskOrigin;
  progress: TaskProgress;
  comfy?: { currentPromptId?: string };
  result?: unknown;
  error?: { message: string; phase?: string };
}

export interface QueueFile {
  version: 1;
  tasks: Task[];
}

export const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'done',
  'error',
  'cancelled',
]);
