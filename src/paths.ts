import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

/** Walk up from a given dir until we find a `package.json`. For comfy-station
 *  there is a single package.json at the repo root (no monorepo), so the first
 *  one found walking up from `src/` is the station root. */
function findRepoRoot(startDir: string): string {
  let cur = startDir;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(`comfy-station: cannot locate repo root from ${startDir}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** The station's data root — holds station.config.json, processes/, outputs/,
 *  models.catalog.json and .runtime/. Resolution order:
 *  1. STATION_REPO_ROOT env (explicit; set by the autostart/installer).
 *  2. Walk up from source to a package.json (dev / `tsx` / `npm start`).
 *  3. Compiled single-exe: no package.json in the bundle → the directory the
 *     executable sits in. Put comfy-station.exe in the station folder (next to
 *     processes/ and station.config.json) and it just works. */
function resolveRepoRoot(): string {
  if (process.env.STATION_REPO_ROOT) return path.resolve(process.env.STATION_REPO_ROOT);
  try {
    return findRepoRoot(here);
  } catch {
    return path.dirname(process.execPath);
  }
}

export const repoRoot: string = resolveRepoRoot();

export const runtimeDir: string = path.join(repoRoot, '.runtime');
export const queueFile: string = path.join(runtimeDir, 'queue.json');
export const statsFile: string = path.join(runtimeDir, 'stats.json');
export const serverLogFile: string = path.join(runtimeDir, 'server.log');
export const comfyLogFile: string = path.join(runtimeDir, 'comfy.log');
export const comfyPidFile: string = path.join(runtimeDir, 'comfy.pid');
export const tmpRoot: string = path.join(runtimeDir, 'tmp');

/** GLOBAL process registry root and shared workflows, plus the outputs dir. */
export const processesDir: string = path.join(repoRoot, 'processes');
export const workflowsDir: string = path.join(repoRoot, 'workflows');
export const outputsDir: string = path.join(repoRoot, 'outputs');

export function ensureRuntimeDirs(): void {
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });
}

/** Convert a repo-relative path to absolute (pass-through if already absolute). */
export function abs(relPath: string): string {
  return path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
}

/** Convert any absolute path under repo root to repo-relative with forward slashes. */
export function toRepoRelative(absPath: string): string {
  const rel = path.relative(repoRoot, absPath);
  return rel.split(path.sep).join('/');
}
