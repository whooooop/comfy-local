import type { Task } from '../queue/types.js';

/** A process selector: exactly one of these identifies what to run. */
export interface TaskSelector {
  processId?: string;
  processPath?: string;
  manifest?: unknown;
}

/** Outcome of resolving a selector to a registry kind. */
export type TaskResolveOutcome =
  | { ok: true; kind: string }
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
