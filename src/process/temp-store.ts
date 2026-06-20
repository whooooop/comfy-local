import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpRoot } from '../paths.js';

export function tmpDirFor(taskId: string): string {
  return path.join(tmpRoot, taskId);
}

export async function ensureTmpDir(taskId: string): Promise<string> {
  const dir = tmpDirFor(taskId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function cleanupTmpDir(taskId: string): Promise<void> {
  const dir = tmpDirFor(taskId);
  await fs.rm(dir, { recursive: true, force: true });
}

export async function writeTmpFile(taskId: string, name: string, buffer: Buffer): Promise<string> {
  const dir = await ensureTmpDir(taskId);
  const p = path.join(dir, name);
  await fs.writeFile(p, buffer);
  return p;
}
