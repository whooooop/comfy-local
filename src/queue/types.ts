export type TaskStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'done'
  | 'error'
  | 'cancelled';

export interface TaskProgress {
  phase: string;
  pct: number;
  nodes?: { finished: number; total: number };
  nodeProgress?: { node?: string; value?: number; max?: number };
  message?: string;
}

export interface Task {
  id: string;
  kind: string;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  input: unknown;
  conflictKey?: string;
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
