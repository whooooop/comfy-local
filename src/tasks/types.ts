import type { Task } from '../queue/types.js';
import type { ManifestTarget } from '../process/executor.js';

/** A process selector: exactly one of these identifies what to run. */
export interface TaskSelector {
  processId?: string;
  processPath?: string;
  manifest?: unknown;
}

/** Outcome of resolving a selector to a registry kind. The resolved target
 *  rides along so the caller can record how to rebuild the pipeline later. */
export type TaskResolveOutcome =
  | { ok: true; kind: string; target: ManifestTarget }
  | { ok: false; code: number; error: string };

/** A finished task's artifact on disk, resolved from the task record — never
 *  from a client-supplied path. */
export interface TaskArtifact {
  taskId: string;
  /** Repo-relative path as recorded by the executor (may point outside repo). */
  file: string;
  absPath: string;
  bytes: number;
  mime: string;
}

export type TaskArtifactOutcome =
  | { ok: true; artifact: TaskArtifact }
  | { ok: false; code: number; error: string };

/** Outcome of a submit/validate call — a plain result the HTTP layer maps to
 *  status codes and the MCP layer maps to a tool response. Never throws for the
 *  expected failure modes (bad input, preflight, conflict). */
export type TaskSubmitOutcome =
  | { ok: false; code: number; error: string; issues?: unknown }
  | { ok: true; kind: 'validated'; input: Record<string, unknown> }
  | { ok: true; kind: 'queued'; task: Task };

export interface TaskSubmitOptions {
  validateOnly?: boolean;
  label?: string;
}
