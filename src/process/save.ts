import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** Write a binary asset atomically. Creates the parent directory if needed. */
export async function saveAssetAtomic(absPath: string, buffer: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmp, buffer);
  await fs.rename(tmp, absPath);
}

/** Sidecar meta path: `out.png` → `out.png.meta.json`. */
export function metaSidecarPath(absAssetPath: string): string {
  return `${absAssetPath}.meta.json`;
}

/** Write generation-provenance metadata next to an asset. Freeform structure
 *  (what was used, not a validated schema): process id, params, seed, stages,
 *  workflow, timing. Overwrites on regeneration. */
export async function writeMetaSidecar(
  absAssetPath: string,
  meta: Record<string, unknown>,
): Promise<void> {
  const sidecar = metaSidecarPath(absAssetPath);
  await fs.mkdir(path.dirname(sidecar), { recursive: true });
  const tmp = `${sidecar}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(meta, null, 2), 'utf8');
  await fs.rename(tmp, sidecar);
}

/** Map a manifest `output` type to a default file extension for save templates. */
export function extForOutput(output: string, fallback = 'png'): string {
  switch (output) {
    case 'image':
      return 'png';
    case 'video':
      return 'mp4';
    case 'model3d':
      return 'glb';
    case 'audio':
      return 'flac';
    case 'text':
      return 'txt';
    default:
      return fallback;
  }
}
