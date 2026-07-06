import type { ComfyClient } from '../comfy/client.js';
import type { ComfyKeeper } from '../comfy/keeper.js';
import { repoRoot } from '../paths.js';
import { logger } from '../logger.js';
import { bus } from '../bus.js';
import { getPipeline } from '../process/registry.js';
import type { CancelToken, PipelineContext } from '../process/types.js';
import { ensureTmpDir, cleanupTmpDir } from '../process/temp-store.js';
import { queue } from './store.js';
import { stats } from './stats.js';
import { MAX_RETRIES } from './types.js';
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

/** Why the active task's AbortController was tripped — distinguishes a user
 *  cancel from a watchdog-confirmed hang (which retries). */
type AbortReason = 'cancel' | 'timeout';

/** How often the watchdog re-checks the active task once it's overdue. */
const WATCHDOG_TICK_MS = 5_000;

interface CurrentRun {
  task: Task;
  ctrl: AbortController;
  needsComfy: boolean;
  reason?: AbortReason;
  /** Last progress pct we saw and when — used to detect a stalled run. */
  lastProgressPct: number;
  lastProgressAt: number;
}

export class Runner {
  private current: CurrentRun | null = null;
  private wakeup: (() => void) | null = null;
  private idleTrimTimer: NodeJS.Timeout | null = null;
  private idleShutdownTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;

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
      this.current.reason = 'cancel';
      this.current.ctrl.abort();
      this.dropActivePrompt(taskId);
      return true;
    }
    return false;
  }

  /** Tear down a task's in-flight ComfyUI prompt when we abandon it (cancel or
   *  watchdog-confirmed hang). /interrupt alone only stops a RUNNING prompt — a
   *  still-pending one would survive and later run as a zombie next to the next
   *  task, putting two prompts in ComfyUI at once. So delete it by id too. Must
   *  run BEFORE requeueToEnd, which drops our record of the prompt id. */
  private dropActivePrompt(taskId: string): void {
    const promptId = queue.byId(taskId)?.comfy?.currentPromptId;
    if (promptId) void this.deps.comfy.deletePrompt(promptId);
    void this.deps.comfy.interrupt();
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

  /** Wipe the entire station queue: abort the active task, clear ComfyUI's own
   *  queue, and drop every task. Operator flood-cleanup / panic button. Returns
   *  how many station tasks were removed. */
  clearAll(): number {
    if (this.current) {
      this.current.reason = 'cancel';
      this.current.ctrl.abort();
      void this.deps.comfy.interrupt();
    }
    void this.deps.comfy.clearQueue();
    let removed = 0;
    for (const t of queue.list()) {
      if (queue.remove(t.id)) {
        removed++;
        bus.emit({ type: 'task-removed', taskId: t.id });
      }
    }
    logger.info({ removed }, 'station queue cleared');
    return removed;
  }

  private onComfyUp(): void {
    // ComfyUI just (re)started — clear anything sitting in its own queue. Our
    // tasks (if any) get resubmitted below by the loop; anything else there
    // bypassed the station and must not run.
    void this.deps.comfy.clearQueue();
    const resumed = queue.resumeAfterComfyRestart();
    if (resumed.length) {
      for (const t of resumed) bus.emit({ type: 'task-queued', taskId: t.id, payload: t });
      this.wake();
    }
  }

  // ---- Watchdog ---------------------------------------------------------

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(() => { void this.watchdogTick(); }, WATCHDOG_TICK_MS);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /** A run is "stalled" if its progress hasn't moved for longer than a
   *  type-scaled window — only meaningful once the task is already overdue. */
  private isStalled(cur: CurrentRun): boolean {
    const stallMs = Math.max(90_000, (cur.task.estimateMs ?? 0) * 0.75);
    return Date.now() - cur.lastProgressAt > stallMs;
  }

  /** Decide whether an overdue task is still genuinely working. For comfy tasks
   *  we trust OUR record of the prompt id over ComfyUI's flaky internal queue. */
  private async verifyAlive(cur: CurrentRun): Promise<'alive' | 'completed' | 'dead' | 'unknown'> {
    const stalled = this.isStalled(cur);
    if (!cur.needsComfy) return stalled ? 'dead' : 'alive';

    const promptId = queue.byId(cur.task.id)?.comfy?.currentPromptId;
    if (!promptId) return stalled ? 'dead' : 'alive';

    try {
      const q = await this.deps.comfy.getQueue();
      const inComfy = [...q.running, ...q.pending].some((r) => r.promptId === promptId);
      if (inComfy) return stalled ? 'dead' : 'alive';
      const hist = await this.deps.comfy.getHistory(promptId);
      if (hist && hist.status?.completed) return 'completed';
      // Not running, not pending, no completed history → ComfyUI dropped it
      // (crash / restart / cleared queue). Untrustworthy — treat as dead.
      return 'dead';
    } catch {
      // Can't reach ComfyUI right now; the comfy-down handler will pause us if
      // it's really down. Don't kill on a transient probe failure.
      return 'unknown';
    }
  }

  private async watchdogTick(): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    const t = queue.byId(cur.task.id);
    if (!t || t.status !== 'running') return;
    if (!t.deadlineAt || Date.now() < Date.parse(t.deadlineAt)) return;

    const verdict = await this.verifyAlive(cur);
    if (this.current !== cur) return; // task finished while we were probing

    if (verdict === 'dead') {
      logger.warn(
        { taskId: t.id, promptId: t.comfy?.currentPromptId },
        'watchdog: task hung past deadline — killing for retry',
      );
      cur.reason = 'timeout';
      cur.ctrl.abort();
      this.dropActivePrompt(t.id);
    } else if (verdict === 'completed') {
      // Finished in ComfyUI but we missed the WS event — give the poller room.
      queue.bumpDeadline(t.id, 30_000);
    } else if (verdict === 'alive') {
      // Slow but progressing — extend by half an estimate.
      queue.bumpDeadline(t.id, Math.max(30_000, (t.estimateMs ?? 60_000) * 0.5));
    }
    // 'unknown' → leave the deadline; re-check next tick.
  }

  // ---- Failure handling -------------------------------------------------

  /** A genuine failure (pipeline error or watchdog-confirmed hang): re-queue at
   *  the end with a bumped retry counter, or give up after MAX_RETRIES and
   *  surface a terminal error the requesting agent will read. */
  private handleFailure(task: Task, message: string): void {
    const retries = queue.byId(task.id)?.retryCount ?? 0;
    if (retries < MAX_RETRIES) {
      const re = queue.requeueToEnd(task.id);
      logger.warn({ taskId: task.id, attempt: re?.retryCount, message }, 'task failed — re-queued for retry');
      if (re) bus.emit({ type: 'task-queued', taskId: task.id, payload: re });
    } else {
      const msg = `генерация невозможна: задача провалилась после ${MAX_RETRIES} попыток (${message})`;
      const updated = queue.setStatus(task.id, 'error', {
        error: { message: msg, phase: task.progress?.phase },
      });
      logger.error({ taskId: task.id, message }, 'task gave up after max retries');
      if (updated) bus.emit({ type: 'task-error', taskId: task.id, payload: updated });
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
    const cur: CurrentRun = {
      task,
      ctrl,
      needsComfy,
      lastProgressPct: 0,
      lastProgressAt: Date.now(),
    };
    this.current = cur;

    const started = queue.setStatus(task.id, 'running', {
      progress: { phase: 'starting', pct: 0 },
    });
    if (started) bus.emit({ type: 'task-started', taskId: task.id, payload: started });
    this.startWatchdog();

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
        if (this.current === cur && progress.pct !== cur.lastProgressPct) {
          cur.lastProgressPct = progress.pct;
          cur.lastProgressAt = Date.now();
        }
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
      const fresh = queue.byId(task.id);
      const durationMs = fresh?.startedAt ? Date.now() - Date.parse(fresh.startedAt) : undefined;
      const updated = queue.setStatus(task.id, 'done', { result });
      if (durationMs && durationMs > 0) {
        stats.record(
          { kind: task.kind, resourceType: task.resourceType, meta: task.meta },
          durationMs,
        );
      }
      if (updated) bus.emit({ type: 'task-done', taskId: task.id, payload: updated });
    } catch (err) {
      const aborted = ctrl.signal.aborted;
      const reason = cur.reason;
      const fresh = queue.byId(task.id);
      if (aborted && fresh?.status === 'paused') {
        // comfy-down pause — nothing to do; resumed on comfy-up.
      } else if (aborted && reason === 'cancel') {
        const updated = queue.setStatus(task.id, 'cancelled');
        if (updated) bus.emit({ type: 'task-cancelled', taskId: task.id, payload: updated });
      } else {
        // Genuine pipeline error OR a watchdog-confirmed hang (reason 'timeout').
        const message =
          reason === 'timeout'
            ? 'watchdog: generation hung past its deadline'
            : (err as Error).message ?? String(err);
        this.handleFailure(task, message);
      }
    } finally {
      this.stopWatchdog();
      this.current = null;
      await cleanupTmpDir(task.id).catch(() => undefined);
      // Retain terminal tasks for the queue view; just keep the file bounded.
      queue.trimTerminalRetention();
    }
  }
}
