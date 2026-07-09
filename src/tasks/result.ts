import fs from 'node:fs';
import path from 'node:path';
import { abs, outputsDir } from '../paths.js';
import { queue } from '../queue/store.js';
import { mimeForPath } from '../http/mime.js';
import type { TaskArtifactOutcome } from './types.js';

/** Locate a finished task's artifact.
 *
 *  The path comes from `task.result.file`, written by the executor — a client
 *  never names a file. That is the whole security model here: a manifest's
 *  `save.dir` may legitimately write outside `outputs/` (project repos do), so
 *  "must live under outputs/" would reject valid artifacts while a
 *  caller-supplied path would open a traversal hole. Neither is needed if the
 *  only reachable paths are ones we wrote ourselves. */
export function resolveArtifact(taskId: string): TaskArtifactOutcome {
  const task = queue.byId(taskId);
  if (!task) return { ok: false, code: 404, error: `task not found: ${taskId}` };
  if (task.status !== 'done') {
    return { ok: false, code: 409, error: `task is ${task.status} — no artifact yet` };
  }

  const result = task.result as { file?: unknown } | undefined;
  const file = typeof result?.file === 'string' ? result.file : undefined;
  if (!file) return { ok: false, code: 409, error: 'task recorded no output file' };

  const absPath = abs(file);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return { ok: false, code: 410, error: `artifact no longer on disk: ${file}` };
  }
  if (!stat.isFile()) return { ok: false, code: 410, error: `artifact is not a file: ${file}` };

  return {
    ok: true,
    artifact: { taskId, file, absPath, bytes: stat.size, mime: mimeForPath(absPath) },
  };
}

/** Where a client fetches this artifact. Relative on purpose — the caller pairs
 *  it with whatever base URL it reached the station on.
 *
 *  Prefer the outputs/ path: it survives a restart, whereas the task-scoped URL
 *  dies as soon as `bootstrapReset` prunes the finished task. Artifacts a
 *  manifest wrote outside outputs/ (project repos do this) have no durable URL,
 *  so those fall back to the task route. */
export function artifactPath(taskId: string, absPath?: string): string {
  if (absPath) {
    const rel = path.relative(outputsDir, absPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const encoded = rel.split(path.sep).map(encodeURIComponent).join('/');
      return `/api/outputs/${encoded}`;
    }
  }
  return `/api/tasks/${encodeURIComponent(taskId)}/result`;
}
