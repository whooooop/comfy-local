import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logger } from '../logger.js';
import type { ComfyClient } from '../comfy/client.js';
import type { ModelDownloadState } from './types.js';

/** ComfyUI models/ subfolders a download may target. Keeps a caller from
 *  writing outside the models tree (the `type` becomes a path segment). */
export const DOWNLOAD_TYPES = [
  'checkpoints',
  'diffusion_models',
  'unet',
  'loras',
  'vae',
  'vae_approx',
  'clip',
  'clip_vision',
  'text_encoders',
  'controlnet',
  'upscale_models',
  'embeddings',
  'style_models',
  'ipadapter',
  'gligen',
  'hypernetworks',
] as const;

export type ModelDownloadType = (typeof DOWNLOAD_TYPES)[number];

/** Derive a safe filename from a URL when the caller didn't supply one. */
function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    // HuggingFace resolve URLs end in the real filename; Civitai often doesn't.
    const base = path.basename(u.pathname);
    if (base && base !== '/' && /\.[a-z0-9]{2,6}$/i.test(base)) return base;
  } catch {
    /* fall through */
  }
  return `model-${Date.now()}.safetensors`;
}

/** Reject path-escaping filenames/types. */
function sanitizeSegment(s: string): string {
  return s.replace(/[\\/]/g, '_').replace(/\.\.+/g, '_');
}

/** Manages model downloads into ComfyUI's models/ tree. In-memory registry —
 *  downloads are transient; a station restart abandons in-flight ones (the
 *  partial .part file is overwritten/cleaned on the next attempt). */
export class DownloadManager {
  private readonly downloads = new Map<string, ModelDownloadState>();

  constructor(
    private readonly modelsDir: string | undefined,
    private readonly comfy: ComfyClient,
  ) {}

  get enabled(): boolean {
    return !!this.modelsDir;
  }

  list(): ModelDownloadState[] {
    return Array.from(this.downloads.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(id: string): ModelDownloadState | undefined {
    return this.downloads.get(id);
  }

  /** Kick off a download; returns its state immediately (status: downloading).
   *  The transfer runs in the background and updates the same state object. */
  start(opts: { url: string; type: string; filename?: string; token?: string }): ModelDownloadState {
    if (!this.modelsDir) throw new Error('downloads disabled: ComfyUI models dir is unknown (managed mode with --base-directory required)');
    if (!(DOWNLOAD_TYPES as readonly string[]).includes(opts.type)) {
      throw new Error(`unknown model type "${opts.type}". Allowed: ${DOWNLOAD_TYPES.join(', ')}`);
    }
    const filename = sanitizeSegment(opts.filename?.trim() || filenameFromUrl(opts.url));
    const destDir = path.join(this.modelsDir, opts.type);
    const dest = path.join(destDir, filename);
    const state: ModelDownloadState = {
      id: randomUUID(),
      url: opts.url,
      type: opts.type,
      filename,
      dest,
      status: 'downloading',
      bytesDownloaded: 0,
      startedAt: new Date().toISOString(),
    };
    this.downloads.set(state.id, state);
    void this.run(state, destDir, opts.token);
    return state;
  }

  private async run(state: ModelDownloadState, destDir: string, token?: string): Promise<void> {
    const tmp = `${state.dest}.part`;
    try {
      await fsp.mkdir(destDir, { recursive: true });
      if (fs.existsSync(state.dest)) {
        throw new Error(`file already exists: ${state.dest} (delete it first to re-download)`);
      }
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(state.url, { headers, redirect: 'follow' });
      if (!res.ok || !res.body) {
        throw new Error(`download failed: HTTP ${res.status} ${res.statusText}`);
      }
      const len = res.headers.get('content-length');
      if (len) state.totalBytes = Number(len);

      const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
      body.on('data', (chunk: Buffer) => {
        state.bytesDownloaded += chunk.length;
      });
      await pipeline(body, fs.createWriteStream(tmp));
      await fsp.rename(tmp, state.dest);

      state.status = 'done';
      state.finishedAt = new Date().toISOString();
      logger.info({ id: state.id, dest: state.dest, bytes: state.bytesDownloaded }, 'model download complete');

      // Refresh the object_info cache so the new file shows up in list_models.
      try {
        await this.comfy.objectInfo(true);
      } catch {
        /* comfy may be down; it'll refresh on next up */
      }
    } catch (err) {
      state.status = 'error';
      state.error = (err as Error).message;
      state.finishedAt = new Date().toISOString();
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      logger.warn({ id: state.id, err: state.error }, 'model download failed');
    }
  }
}
