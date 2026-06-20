import type { ComfyClient } from '../comfy/client.js';
import type { ComfyKeeper } from '../comfy/keeper.js';
import { repoRoot } from '../paths.js';
import { logger } from '../logger.js';
import { bus } from '../bus.js';
import { getPipeline } from '../process/registry.js';
import type { CancelToken, PipelineContext } from '../process/types.js';
import { ensureTmpDir, cleanupTmpDir } from '../process/temp-store.js';
import { queue } from './store.js';
import type { Task, TaskProgress } from './types.js';

export interface RunnerDeps {
  comfy: ComfyClient;
  keeper: ComfyKeeper;
  idleTrimDelayMs?: number;
  /** 0 / undefined = don't shut ComfyUI down while idle. */
  idleShutdownDelayMs?: number;
}

class CancelledError extends Error {
  constructor() { super('Cancelled'); this.name = 'CancelledError'; }
}

export class Runner {
  private current: { task: Task; ctrl: AbortController } | null = null;
  private wakeup: (() => void) | null = null;
  private idleTrimTimer: NodeJS.Timeout | null = null;
  private idleShutdownTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: RunnerDeps) {
    bus.subscribe((event) => {
      if (event.type === 'comfy-down') this.onComfyDown();
      if (event.type === 'comfy-up') this.onComfyUp();
    });
  }

  /** Schedule a working-set trim if the queue is empty. Cancelled (debounced)
   *  when a new task arrives. */
  private scheduleIdleTrim(): void {
    if (this.idleTrimTimer) clearTimeout(this.idleTrimTimer);
    const delay = this.deps.idleTrimDelayMs ?? 15_000;
    this.idleTrimTimer = setTimeout(() => {
      this.idleTrimTimer = null;
      if (this.current) return;
      if (queue.nextQueued()) return;
      this.deps.keeper.trimMemory();
    }, delay);
  }

  private cancelIdleTrim(): void {
    if (this.idleTrimTimer) {
      clearTimeout(this.idleTrimTimer);
      this.idleTrimTimer = null;
    }
  }

  /** Full ComfyUI shutdown after a long idle. Reset on enqueue; the next task
   *  brings the process back via keeper.ensureUp(). */
  private scheduleIdleShutdown(): void {
    const delay = this.deps.idleShutdownDelayMs;
    if (!delay || delay <= 0) return;
    if (this.idleShutdownTimer) clearTimeout(this.idleShutdownTimer);
    this.idleShutdownTimer = setTimeout(() => {
      this.idleShutdownTimer = null;
      if (this.current) return;
      if (queue.nextQueued()) return;
      void this.deps.keeper.idleShutdown();
    }, delay);
  }

  private cancelIdleShutdown(): void {
    if (this.idleShutdownTimer) {
      clearTimeout(this.idleShutdownTimer);
      this.idleShutdownTimer = null;
    }
  }

  /** Main loop. Runs until the process exits. */
  async loop(): Promise<void> {
    while (true) {
      const next = queue.nextQueued();
      if (!next) {
        this.scheduleIdleTrim();
        this.scheduleIdleShutdown();
        await this.sleep();
        continue;
      }
      try {
        await this.execute(next);
      } catch (err) {
        logger.error({ err: (err as Error).message }, 'runner caught unexpected error');
      }
    }
  }

  cancel(taskId: string): boolean {
    const t = queue.byId(taskId);
    if (!t) return false;
    if (t.status === 'queued') {
      queue.setStatus(taskId, 'cancelled');
      const fresh = queue.byId(taskId);
      if (fresh) bus.emit({ type: 'task-cancelled', taskId, payload: fresh });
      return true;
    }
    if ((t.status === 'running' || t.status === 'paused') && this.current?.task.id === taskId) {
      this.current.ctrl.abort();
      const promptId = t.comfy?.currentPromptId;
      if (promptId) void this.deps.comfy.interrupt();
      return true;
    }
    return false;
  }

  private wake(): void {
    if (this.wakeup) {
      const w = this.wakeup;
      this.wakeup = null;
      w();
    }
  }

  private sleep(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      this.wakeup = () => { clearTimeout(timer); resolve(); };
    });
  }

  /** Notify the loop that the queue may have new work. */
  notifyEnqueue(): void {
    this.cancelIdleTrim();
    this.cancelIdleShutdown();
    this.wake();
  }

  private onComfyDown(): void {
    if (!this.current) return;
    // Local-only processes (ffmpeg/file ops) must not be interrupted when comfy
    // goes down — that's noise, not a dependency.
    const pipeline = getPipeline(this.current.task.kind);
    if (pipeline && pipeline.requiresComfy === false) return;
    const paused = queue.pauseActive();
    if (paused) {
      bus.emit({ type: 'task-error', taskId: paused.id, payload: paused });
      this.current.ctrl.abort();
    }
  }

  private onComfyUp(): void {
    const resumed = queue.resumeAfterComfyRestart();
    if (resumed.length) {
      for (const t of resumed) bus.emit({ type: 'task-queued', taskId: t.id, payload: t });
      this.wake();
    }
  }

  private async execute(task: Task): Promise<void> {
    const pipeline = getPipeline(task.kind);
    if (!pipeline) {
      const updated = queue.setStatus(task.id, 'error', {
        error: { message: `unknown pipeline kind: ${task.kind}` },
      });
      if (updated) bus.emit({ type: 'task-error', taskId: task.id, payload: updated });
      return;
    }

    // Block until ComfyUI is up — but only for pipelines that send it prompts.
    const needsComfy = pipeline.requiresComfy !== false;
    if (needsComfy && !this.deps.keeper.isUp()) {
      try {
        await this.deps.keeper.ensureUp(90_000);
      } catch {
        const updated = queue.setStatus(task.id, 'paused', {
          progress: { phase: 'waiting-for-comfy', pct: 0 },
        });
        if (updated) {
          bus.emit({ type: 'task-progress', taskId: task.id, payload: { progress: updated.progress } });
        }
        return;
      }
    }

    const ctrl = new AbortController();
    this.current = { task, ctrl };

    const started = queue.setStatus(task.id, 'running', {
      progress: { phase: 'starting', pct: 0 },
    });
    if (started) bus.emit({ type: 'task-started', taskId: task.id, payload: started });

    const tmpDir = await ensureTmpDir(task.id);
    const cancel: CancelToken = {
      isCancelled: () => ctrl.signal.aborted,
      throwIfCancelled: () => { if (ctrl.signal.aborted) throw new CancelledError(); },
      signal: () => ctrl.signal,
    };

    const ctx: PipelineContext = {
      taskId: task.id,
      repoRoot,
      comfy: this.deps.comfy,
      logger: logger.child({ taskId: task.id, kind: task.kind }),
      cancel,
      tmpDir,
      emit: (progress: TaskProgress) => {
        const updated = queue.patch(task.id, (t) => { t.progress = progress; });
        if (updated) {
          bus.emit({ type: 'task-progress', taskId: task.id, payload: { progress: updated.progress } });
        }
      },
      setCurrentPromptId: (promptId) => {
        queue.patch(task.id, (t) => {
          t.comfy = t.comfy ?? {};
          if (promptId) t.comfy.currentPromptId = promptId;
          else delete t.comfy.currentPromptId;
        });
      },
    };

    try {
      const input = pipeline.validateInput(task.input);
      const result = await pipeline.run(input, ctx);
      const updated = queue.setStatus(task.id, 'done', { result });
      if (updated) bus.emit({ type: 'task-done', taskId: task.id, payload: updated });
    } catch (err) {
      const cancelled = ctrl.signal.aborted;
      const stillRunning = queue.byId(task.id)?.status === 'running';
      if (cancelled && !stillRunning) {
        // paused; nothing to do
      } else if (cancelled && stillRunning) {
        const updated = queue.setStatus(task.id, 'cancelled');
        if (updated) bus.emit({ type: 'task-cancelled', taskId: task.id, payload: updated });
      } else {
        const message = (err as Error).message ?? String(err);
        const phase = task.progress?.phase;
        const updated = queue.setStatus(task.id, 'error', { error: { message, phase } });
        logger.error({ err: message, phase, taskId: task.id }, 'pipeline failed');
        if (updated) bus.emit({ type: 'task-error', taskId: task.id, payload: updated });
      }
    } finally {
      this.current = null;
      await cleanupTmpDir(task.id).catch(() => undefined);
      const final = queue.byId(task.id);
      if (final && (final.status === 'done' || final.status === 'error' || final.status === 'cancelled')) {
        queue.remove(task.id);
        bus.emit({ type: 'task-removed', taskId: task.id });
      }
    }
  }
}
