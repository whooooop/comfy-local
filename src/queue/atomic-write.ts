import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../logger.js';

/** Atomically write JSON to `target` (tmp file + rename). On Windows a rename
 *  can fail with EPERM/EBUSY if the file is held open (IDE, antivirus, preview);
 *  retry with backoff, then fall back to a direct write so we never crash or
 *  lose data. Shared by the queue store and the stats store. */
export async function writeJsonAtomic(target: string, data: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  let lastErr: NodeJS.ErrnoException | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsp.rename(tmp, target);
      return;
    } catch (err) {
      lastErr = err as NodeJS.ErrnoException;
      if (lastErr.code !== 'EPERM' && lastErr.code !== 'EBUSY') throw err;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
  try {
    const buf = await fsp.readFile(tmp);
    await fsp.writeFile(target, buf);
    await fsp.unlink(tmp).catch(() => undefined);
    logger.warn({ code: lastErr?.code, target }, 'atomic write rename blocked — fell back to direct write');
  } catch {
    throw lastErr;
  }
}
