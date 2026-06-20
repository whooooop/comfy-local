import type { Logger } from '../logger.js';
import type { ComfyClient } from '../comfy/client.js';
import type { TaskProgress } from '../queue/types.js';

export interface CancelToken {
  isCancelled(): boolean;
  throwIfCancelled(): void;
  signal(): AbortSignal;
}

export interface PipelineContext {
  taskId: string;
  repoRoot: string;
  comfy: ComfyClient;
  logger: Logger;
  cancel: CancelToken;
  /** `.runtime/tmp/<taskId>/`, exists when the run starts. Cleaned up by runner. */
  tmpDir: string;
  /** Patch task.progress + broadcast 'task-progress' event. */
  emit(progress: TaskProgress): void;
  /** Persist task.comfy.currentPromptId so cancel/interrupt knows what to abort. */
  setCurrentPromptId(promptId: string | undefined): void;
}

export interface PreflightContext {
  repoRoot: string;
}

export interface Pipeline<Input, Result> {
  /** Unique kind, used in `POST /api/tasks/:kind` and stored in queue.json.
   *  For manifest-backed processes this equals `process.id`. */
  kind: string;
  /** Validate raw input from REST. Throw `ZodError` (or any Error) on invalid. */
  validateInput(raw: unknown): Input;
  /** Cheap pre-queue check (workflow files exist? patch paths resolve?). */
  preflight?(input: Input, ctx: PreflightContext): Promise<void>;
  /** Conflict key for idempotency. Default: stable JSON.stringify(input). */
  conflictKey?(input: Input): string;
  /** Does this pipeline submit prompts to ComfyUI? Default: true.
   *  Runner blocks the task until keeper.isUp() for ComfyUI-dependent pipelines.
   *  Set `false` for local-only processes (ffmpeg, file ops). */
  requiresComfy?: boolean;
  run(input: Input, ctx: PipelineContext): Promise<Result>;
}
