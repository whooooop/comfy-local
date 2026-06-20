import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { queueFile, runtimeDir } from '../paths.js';
import { logger } from '../logger.js';
import type { QueueFile, Task, TaskStatus } from './types.js';
import { TERMINAL_STATUSES } from './types.js';

const EMPTY: QueueFile = { version: 1, tasks: [] };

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

  /** Reset transient statuses on bootstrap: any non-terminal task is requeued.
   *  Terminal tasks (done/error/cancelled) are removed — they must not linger
   *  in the queue after a server restart. */
  bootstrapReset(): void {
    let requeued = 0;
    const beforePruned = this.data.tasks.length;
    this.data.tasks = this.data.tasks.filter((t) => !TERMINAL_STATUSES.has(t.status));
    const pruned = beforePruned - this.data.tasks.length;
    for (const t of this.data.tasks) {
      t.status = 'queued';
      delete t.startedAt;
      delete t.comfy;
      t.progress = { phase: 'queued', pct: 0 };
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

  add(input: Omit<Task, 'id' | 'status' | 'createdAt' | 'progress'>): Task {
    const task: Task = {
      ...input,
      id: randomUUID(),
      status: 'queued',
      createdAt: new Date().toISOString(),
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
      t.status = status;
      if (status === 'running' && !t.startedAt) t.startedAt = new Date().toISOString();
      if (TERMINAL_STATUSES.has(status)) t.finishedAt = new Date().toISOString();
      if (extra) Object.assign(t, extra);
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

  /** Move paused → queued (used when ComfyUI restarts). */
  resumeAfterComfyRestart(): Task[] {
    const touched: Task[] = [];
    for (const t of this.data.tasks) {
      if (t.status === 'paused') {
        t.status = 'queued';
        delete t.comfy;
        t.progress = { phase: 'queued', pct: 0 };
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
    void this.persist();
    return t;
  }

  private writing: Promise<void> = Promise.resolve();

  private persist(): Promise<void> {
    // Serialize writes to avoid two renames stomping each other. Catch errors
    // here — otherwise a rejection from a void call escapes to
    // unhandledRejection and crashes the server (Node 22 default).
    this.writing = this.writing.then(() => this.writeNow()).catch((err) => {
      logger.error({ err: (err as Error).message }, 'queue persist failed');
    });
    return this.writing;
  }

  private async writeNow(): Promise<void> {
    await fsp.mkdir(path.dirname(queueFile), { recursive: true });
    const tmp = `${queueFile}.${randomUUID().slice(0, 8)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
    // Windows: if queue.json is open in another process (IDE, antivirus,
    // explorer preview), rename fails with EPERM. Retry with backoff; as a
    // last resort fall back to a direct write (loses atomicity but keeps data
    // and doesn't crash the server).
    let lastErr: NodeJS.ErrnoException | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fsp.rename(tmp, queueFile);
        return;
      } catch (err) {
        lastErr = err as NodeJS.ErrnoException;
        if (lastErr.code !== 'EPERM' && lastErr.code !== 'EBUSY') throw err;
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
    }
    try {
      const buf = await fsp.readFile(tmp);
      await fsp.writeFile(queueFile, buf);
      await fsp.unlink(tmp).catch(() => undefined);
      logger.warn(
        { code: lastErr?.code },
        'queue.json rename blocked — fell back to direct write',
      );
    } catch {
      throw lastErr;
    }
  }
}

export const queue = new QueueStore();
