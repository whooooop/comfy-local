import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { queueFile, runtimeDir } from '../paths.js';
import { logger } from '../logger.js';
import { writeJsonAtomic } from './atomic-write.js';
import { deadlineFromNow } from './estimate.js';
import type { QueueFile, ResourceType, Task, TaskMeta, TaskOrigin, TaskStatus } from './types.js';
import { TERMINAL_STATUSES } from './types.js';

const EMPTY: QueueFile = { version: 1, tasks: [] };

/** Keep at most this many finished tasks (and no older than the age cap) so the
 *  queue view can show recent outcomes without growing unbounded. */
const TERMINAL_KEEP = 30;
const TERMINAL_MAX_AGE_MS = 60 * 60_000;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Human-readable, sortable task id: `<process>-YYYYMMDD-HHmmss-xxxx`.
 *  You can tell at a glance WHICH recipe and WHEN it was queued. The random
 *  suffix keeps it unique within the same second. */
function readableId(kind: string): string {
  const d = new Date();
  const stamp =
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const slug =
    kind
      .split('@')[0] // drop the local/inline hash suffix — keep the process id
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'task';
  return `${slug}-${stamp}-${randomUUID().slice(0, 4)}`;
}

/** Backfill fields added after a queue.json was first written, so older files
 *  (and any hand-edited ones) load without `undefined` surprises. */
function normalize(t: Task): Task {
  if (!Array.isArray(t.statusHistory)) {
    t.statusHistory = [{ status: t.status, at: t.startedAt ?? t.createdAt }];
  }
  if (typeof t.retryCount !== 'number') t.retryCount = 0;
  if (!t.resourceType) t.resourceType = 'image';
  return t;
}

export interface AddTaskInput {
  kind: string;
  input: unknown;
  conflictKey?: string;
  label?: string;
  resourceType: ResourceType;
  meta?: TaskMeta;
  estimateMs?: number;
  estimateSource?: 'stats' | 'default';
  origin?: TaskOrigin;
}

export class QueueStore {
  private data: QueueFile = EMPTY;

  load(): void {
    if (!fs.existsSync(queueFile)) {
      this.data = { version: 1, tasks: [] };
      return;
    }
    try {
      const raw = fs.readFileSync(queueFile, 'utf8');
      const parsed = JSON.parse(raw) as QueueFile;
      if (parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
        throw new Error('unexpected queue.json shape');
      }
      parsed.tasks.forEach(normalize);
      this.data = parsed;
    } catch (err) {
      const corruptPath = path.join(
        runtimeDir,
        `queue.json.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`,
      );
      fs.renameSync(queueFile, corruptPath);
      logger.error(
        { err: (err as Error).message, corruptPath },
        'queue.json corrupt — moved aside, starting fresh',
      );
      this.data = { version: 1, tasks: [] };
    }
  }

  /** Reset transient statuses on bootstrap: any non-terminal task is requeued
   *  (retry count preserved). Terminal tasks (done/error/cancelled) are removed
   *  — they must not linger after a server restart. */
  bootstrapReset(): void {
    let requeued = 0;
    const beforePruned = this.data.tasks.length;
    this.data.tasks = this.data.tasks.filter((t) => !TERMINAL_STATUSES.has(t.status));
    const pruned = beforePruned - this.data.tasks.length;
    for (const t of this.data.tasks) {
      t.status = 'queued';
      delete t.startedAt;
      delete t.comfy;
      delete t.deadlineAt;
      t.progress = { phase: 'queued', pct: 0 };
      t.statusHistory.push({ status: 'queued', at: new Date().toISOString() });
      requeued++;
    }
    if (pruned > 0 || requeued > 0) {
      logger.info({ requeued, pruned }, 'queue bootstrap');
      void this.persist();
    }
  }

  list(): Task[] {
    return this.data.tasks.slice();
  }

  byId(id: string): Task | undefined {
    return this.data.tasks.find((t) => t.id === id);
  }

  /** Active task = the single task currently running or paused. */
  active(): Task | undefined {
    return this.data.tasks.find((t) => t.status === 'running' || t.status === 'paused');
  }

  /** First queued task (FIFO). */
  nextQueued(): Task | undefined {
    return this.data.tasks.find((t) => t.status === 'queued');
  }

  hasNonTerminalWithKey(kind: string, conflictKey: string): boolean {
    return this.data.tasks.some(
      (t) =>
        t.kind === kind &&
        t.conflictKey === conflictKey &&
        !TERMINAL_STATUSES.has(t.status),
    );
  }

  add(input: AddTaskInput): Task {
    let id = readableId(input.kind);
    while (this.byId(id)) id = readableId(input.kind);
    const now = new Date().toISOString();
    const task: Task = {
      id,
      kind: input.kind,
      status: 'queued',
      label: input.label,
      resourceType: input.resourceType,
      meta: input.meta,
      createdAt: now,
      statusHistory: [{ status: 'queued', at: now }],
      retryCount: 0,
      estimateMs: input.estimateMs,
      estimateSource: input.estimateSource,
      input: input.input,
      conflictKey: input.conflictKey,
      origin: input.origin,
      progress: { phase: 'queued', pct: 0 },
    };
    this.data.tasks.push(task);
    void this.persist();
    return task;
  }

  patch(id: string, patcher: (t: Task) => void): Task | undefined {
    const t = this.byId(id);
    if (!t) return undefined;
    patcher(t);
    void this.persist();
    return t;
  }

  setStatus(id: string, status: TaskStatus, extra?: Partial<Task>): Task | undefined {
    return this.patch(id, (t) => {
      const changed = t.status !== status;
      t.status = status;
      if (status === 'running' && !t.startedAt) t.startedAt = new Date().toISOString();
      if (status === 'running') t.deadlineAt = deadlineFromNow(t);
      if (TERMINAL_STATUSES.has(status)) {
        t.finishedAt = new Date().toISOString();
        delete t.deadlineAt;
      }
      if (changed) t.statusHistory.push({ status, at: new Date().toISOString() });
      if (extra) Object.assign(t, extra);
    });
  }

  /** Re-queue a failed/hung task at the END of the line, bumping its retry
   *  counter and clearing run state. Returns the task or undefined. */
  requeueToEnd(id: string): Task | undefined {
    const idx = this.data.tasks.findIndex((t) => t.id === id);
    if (idx < 0) return undefined;
    const [t] = this.data.tasks.splice(idx, 1);
    t.status = 'queued';
    t.retryCount += 1;
    delete t.startedAt;
    delete t.finishedAt;
    delete t.comfy;
    delete t.deadlineAt;
    t.progress = { phase: 'queued', pct: 0 };
    t.statusHistory.push({ status: 'queued', at: new Date().toISOString() });
    this.data.tasks.push(t);
    void this.persist();
    return t;
  }

  /** Extend the active task's watchdog deadline (it's slow but alive). */
  bumpDeadline(id: string, addMs: number): void {
    this.patch(id, (t) => {
      const base = t.deadlineAt ? Date.parse(t.deadlineAt) : Date.now();
      t.deadlineAt = new Date(Math.max(base, Date.now()) + addMs).toISOString();
    });
  }

  /** Remove a task from the queue. Returns the removed task or undefined. */
  remove(id: string): Task | undefined {
    const idx = this.data.tasks.findIndex((t) => t.id === id);
    if (idx < 0) return undefined;
    const [removed] = this.data.tasks.splice(idx, 1);
    void this.persist();
    return removed;
  }

  /** Drop all done/error/cancelled. Returns the number removed. */
  pruneTerminal(): number {
    const before = this.data.tasks.length;
    this.data.tasks = this.data.tasks.filter((t) => !TERMINAL_STATUSES.has(t.status));
    const removed = before - this.data.tasks.length;
    if (removed > 0) void this.persist();
    return removed;
  }

  /** Trim retained terminal tasks to the most recent TERMINAL_KEEP and drop any
   *  older than the age cap — keeps the queue file bounded while still showing
   *  recent outcomes. */
  trimTerminalRetention(): void {
    const now = Date.now();
    const terminal = this.data.tasks
      .filter((t) => TERMINAL_STATUSES.has(t.status))
      .sort(
        (a, b) =>
          Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt),
      );
    const drop = new Set<string>();
    terminal.forEach((t, i) => {
      const age = t.finishedAt ? now - Date.parse(t.finishedAt) : 0;
      if (i >= TERMINAL_KEEP || age > TERMINAL_MAX_AGE_MS) drop.add(t.id);
    });
    if (!drop.size) return;
    this.data.tasks = this.data.tasks.filter((t) => !drop.has(t.id));
    void this.persist();
  }

  /** Move paused → queued (used when ComfyUI restarts). */
  resumeAfterComfyRestart(): Task[] {
    const touched: Task[] = [];
    for (const t of this.data.tasks) {
      if (t.status === 'paused') {
        t.status = 'queued';
        delete t.comfy;
        delete t.deadlineAt;
        t.progress = { phase: 'queued', pct: 0 };
        t.statusHistory.push({ status: 'queued', at: new Date().toISOString() });
        touched.push(t);
      }
    }
    if (touched.length) void this.persist();
    return touched;
  }

  pauseActive(): Task | undefined {
    const t = this.active();
    if (!t || t.status !== 'running') return undefined;
    t.status = 'paused';
    delete t.deadlineAt;
    t.statusHistory.push({ status: 'paused', at: new Date().toISOString() });
    void this.persist();
    return t;
  }

  private writing: Promise<void> = Promise.resolve();

  private persist(): Promise<void> {
    // Serialize writes to avoid two renames stomping each other. Catch errors
    // here — otherwise a rejection from a void call escapes to
    // unhandledRejection and crashes the server (Node 22 default).
    this.writing = this.writing
      .then(() => writeJsonAtomic(queueFile, this.data))
      .catch((err) => {
        logger.error({ err: (err as Error).message }, 'queue persist failed');
      });
    return this.writing;
  }
}

export const queue = new QueueStore();
