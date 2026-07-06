import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { ComfyPromptGraph } from './workflow-patch.js';

export type { ComfyPromptGraph } from './workflow-patch.js';

export interface UploadResult {
  name: string;
  subfolder: string;
  type: 'input' | 'output' | 'temp';
}

export interface SubmitResult {
  prompt_id: string;
  number: number;
  node_errors: Record<string, unknown>;
}

export interface ExecutedOutput {
  filename: string;
  subfolder: string;
  type: string;
}

/** ComfyUI /history output buckets — a node may emit images, gifs/videos,
 *  3d meshes, or audio depending on the SaveX node used. */
export interface HistoryEntry {
  prompt: unknown;
  outputs: Record<
    string,
    {
      images?: ExecutedOutput[];
      gifs?: ExecutedOutput[];
      videos?: ExecutedOutput[];
      audio?: ExecutedOutput[];
      [bucket: string]: ExecutedOutput[] | undefined;
    }
  >;
  status?: { completed?: boolean; status_str?: string; messages?: unknown[] };
}

export interface GenerationProgress {
  kind: 'queued' | 'executing' | 'step' | 'state' | 'done' | 'error';
  node?: string;
  value?: number;
  max?: number;
  finishedNodes?: number;
  seenNodes?: number;
  totalNodes?: number;
  message?: string;
}

interface ProgressStateNode {
  value: number;
  max: number;
  state: 'pending' | 'running' | 'finished' | string;
  node_id: string;
  display_node_id?: string;
}

export interface ComfyClientOptions {
  /** Base URL of the running ComfyUI instance, e.g. http://127.0.0.1:8000.
   *  A getter so the keeper can change ports between restarts. */
  getBaseUrl(): string;
  /** Stable client_id for this server session (filters ws events). */
  clientId?: string;
}

export class ComfyClient {
  private readonly clientId: string;
  private objectInfoCache: Record<string, unknown> | null = null;

  constructor(private readonly opts: ComfyClientOptions) {
    this.clientId = opts.clientId ?? randomUUID();
  }

  private base(): string {
    return this.opts.getBaseUrl().replace(/\/$/, '');
  }

  /** GET /queue — cheap healthcheck that doesn't probe CUDA (avoids GIL stalls). */
  async ping(timeoutMs = 3_000): Promise<void> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.base()}/queue`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`ComfyUI ping ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET /object_info — full node catalog (class_types + input specs + enum
   *  values like checkpoint/lora/sampler names). Cached in-memory; pass
   *  `force` to refetch after installing models. */
  async objectInfo(force = false): Promise<Record<string, unknown>> {
    if (this.objectInfoCache && !force) return this.objectInfoCache;
    const res = await fetch(`${this.base()}/object_info`);
    if (!res.ok) throw new Error(`ComfyUI /object_info ${res.status}`);
    this.objectInfoCache = (await res.json()) as Record<string, unknown>;
    return this.objectInfoCache;
  }

  /** POST /upload/image (multipart). Always sends `overwrite=true`. */
  async uploadImage(buffer: Buffer, filename: string): Promise<UploadResult> {
    const fd = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], { type: 'image/png' });
    fd.append('image', blob, filename);
    fd.append('type', 'input');
    fd.append('subfolder', '');
    fd.append('overwrite', 'true');
    const res = await fetch(`${this.base()}/upload/image`, { method: 'POST', body: fd });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ComfyUI upload ${res.status}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as UploadResult;
  }

  /** POST /upload/image (multipart) for video files. ComfyUI accepts video
   *  through the same endpoint as images — VHS_LoadVideo reads by filename
   *  from input/. The field is still named "image". */
  async uploadVideo(buffer: Buffer, filename: string): Promise<UploadResult> {
    const fd = new FormData();
    const ext = filename.split('.').pop()?.toLowerCase() ?? 'mp4';
    const mime = ext === 'webm' ? 'video/webm' : ext === 'mov' ? 'video/quicktime' : 'video/mp4';
    const blob = new Blob([new Uint8Array(buffer)], { type: mime });
    fd.append('image', blob, filename);
    fd.append('type', 'input');
    fd.append('subfolder', '');
    fd.append('overwrite', 'true');
    const res = await fetch(`${this.base()}/upload/image`, { method: 'POST', body: fd });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ComfyUI upload (video) ${res.status}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as UploadResult;
  }

  /** POST /free — unload models and free VRAM. Best-effort. */
  async freeMemory(unloadModels = true): Promise<void> {
    try {
      const res = await fetch(`${this.base()}/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unload_models: unloadModels, free_memory: true }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`ComfyUI /free ${res.status}: ${text.slice(0, 200)}`);
      }
    } catch (e) {
      // best-effort: if /free fails the pipeline continues — worst case OOM next stage.
      // eslint-disable-next-line no-console
      console.warn('ComfyUI freeMemory failed (continuing):', e);
    }
  }

  /** This server session's stable client_id — tags every /prompt we submit so
   *  we can tell our work apart from anything pushed straight to :8000. */
  get ownClientId(): string {
    return this.clientId;
  }

  /** GET /queue parsed into prompt_id + client_id per item. ComfyUI returns
   *  each entry as `[number, prompt_id, prompt, extra_data, outputs]`; the
   *  submitter's client_id lives in `extra_data.client_id`. */
  async getQueue(): Promise<{
    running: Array<{ promptId: string; clientId?: string }>;
    pending: Array<{ promptId: string; clientId?: string }>;
  }> {
    const res = await fetch(`${this.base()}/queue`);
    if (!res.ok) throw new Error(`ComfyUI /queue ${res.status}`);
    const data = (await res.json()) as {
      queue_running?: unknown[][];
      queue_pending?: unknown[][];
    };
    const parse = (arr?: unknown[][]): Array<{ promptId: string; clientId?: string }> =>
      (arr ?? [])
        .map((it) => {
          const promptId = String(it?.[1] ?? '');
          const extra = it?.[3] as { client_id?: string } | undefined;
          return { promptId, clientId: extra?.client_id };
        })
        .filter((x) => x.promptId);
    return { running: parse(data.queue_running), pending: parse(data.queue_pending) };
  }

  /** Wipe ComfyUI's own queue completely (clear pending + interrupt running).
   *  Called on comfy-up and on a station queue clear so stray work never runs. */
  async clearQueue(): Promise<void> {
    try {
      await fetch(`${this.base()}/queue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      await this.interrupt();
    } catch {
      // best-effort
    }
  }

  /** POST /queue {delete:[id]} — remove ONE prompt from ComfyUI's queue by id.
   *  Essential when abandoning a task (cancel / watchdog-confirmed hang):
   *  /interrupt only stops the RUNNING prompt, so a prompt we gave up on while it
   *  was still *pending* would otherwise linger in ComfyUI and later run as a
   *  zombie alongside the next task. Deleting by id removes it whether it's
   *  pending or already gone. Best-effort. */
  async deletePrompt(promptId: string): Promise<void> {
    try {
      await fetch(`${this.base()}/queue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delete: [promptId] }),
      });
    } catch {
      // best-effort
    }
  }

  /** Pre-submit hard guarantee for single-flight: ComfyUI's queue MUST be empty
   *  before we hand it our one in-flight prompt. The station is the only
   *  legitimate producer AND runs strictly serial, so at submit time there can be
   *  NO valid station prompt in ComfyUI. Anything still queued here is stale — a
   *  foreign push straight to :8000, or an orphan we abandoned whose /interrupt
   *  didn't remove it (it was only pending). Delete every pending item and
   *  interrupt anything running so we always start from a clean slate. Returns
   *  how many items were cleared. Best-effort. */
  async enforceEmptyQueue(): Promise<number> {
    try {
      const { pending, running } = await this.getQueue();
      if (pending.length) {
        await fetch(`${this.base()}/queue`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ delete: pending.map((p) => p.promptId) }),
        });
      }
      if (running.length) await this.interrupt();
      return pending.length + running.length;
    } catch {
      return 0;
    }
  }

  /** POST /prompt — enqueue an API-format workflow. */
  async submitPrompt(graph: ComfyPromptGraph): Promise<SubmitResult> {
    // Single-flight guard: the queue must be empty before we hand ComfyUI our
    // (one and only) in-flight prompt — clear any stale item, foreign OR an
    // orphan of ours, so two prompts can never coexist in ComfyUI.
    const cleared = await this.enforceEmptyQueue();
    if (cleared) {
      // eslint-disable-next-line no-console
      console.warn(`[station] cleared ${cleared} stale ComfyUI queue item(s) before submit`);
    }
    const res = await fetch(`${this.base()}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: graph, client_id: this.clientId }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ComfyUI /prompt ${res.status}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as SubmitResult;
  }

  /** GET /history/<id> — final result after execution_success. */
  async getHistory(promptId: string): Promise<HistoryEntry | null> {
    const res = await fetch(`${this.base()}/history/${promptId}`);
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, HistoryEntry>;
    return data[promptId] ?? null;
  }

  /** POST /interrupt — best-effort cancel of the running prompt. */
  async interrupt(): Promise<void> {
    try {
      await fetch(`${this.base()}/interrupt`, { method: 'POST' });
    } catch {
      // best-effort
    }
  }

  /** GET /view?filename=… → Buffer. */
  async fetchOutput(out: ExecutedOutput): Promise<Buffer> {
    const qs = new URLSearchParams({
      filename: out.filename,
      subfolder: out.subfolder ?? '',
      type: out.type ?? 'output',
    });
    const res = await fetch(`${this.base()}/view?${qs.toString()}`);
    if (!res.ok) throw new Error(`ComfyUI fetch output ${res.status}`);
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  /** Listen to /ws until our prompt_id finishes (success / error / timeout). */
  watchPrompt(
    promptId: string,
    onProgress: (p: GenerationProgress) => void,
    opts: { timeoutMs?: number; totalNodes?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const timeout = opts.timeoutMs ?? 20 * 60_000;
    const totalNodes = opts.totalNodes;

    let finishedNodes = 0;
    let seenNodes = 0;
    let runningValue: number | undefined;
    let runningMax: number | undefined;
    let runningNode: string | undefined;

    const emit = (
      partial: Partial<GenerationProgress> & { kind: GenerationProgress['kind'] },
    ): void => {
      onProgress({
        finishedNodes,
        seenNodes,
        totalNodes,
        node: runningNode,
        value: runningValue,
        max: runningMax,
        ...partial,
      });
    };

    const wsUrl =
      this.base().replace(/^http/, 'ws') + `/ws?clientId=${encodeURIComponent(this.clientId)}`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('ComfyUI generation timed out'));
      }, timeout);
      const onAbort = (): void => {
        ws.close();
        clearTimeout(timer);
        reject(new Error('Cancelled'));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const finish = (success: boolean, err?: Error): void => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        ws.close();
        if (success) resolve();
        else reject(err ?? new Error('unknown ComfyUI error'));
      };

      ws.on('error', (err) => finish(false, err instanceof Error ? err : new Error(String(err))));

      ws.on('message', (raw) => {
        if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) return;
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        // ComfyUI sends binary preview frames — they don't parse as JSON, skip.
        if (!text.startsWith('{')) return;
        let msg: { type: string; data: Record<string, unknown> };
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        const data = msg.data ?? {};
        const ours = data.prompt_id === promptId || data.prompt_id === undefined;
        if (!ours) return;

        switch (msg.type) {
          case 'execution_start':
          case 'execution_cached':
            runningNode = String(data.node ?? '') || undefined;
            emit({ kind: 'executing' });
            break;

          case 'executing': {
            // Legacy: node===null → done.
            if (data.node === null && data.prompt_id === promptId) {
              runningNode = undefined;
              runningValue = undefined;
              runningMax = undefined;
              emit({ kind: 'done' });
              finish(true);
            } else {
              runningNode = String(data.node ?? '') || undefined;
              runningValue = undefined;
              runningMax = undefined;
              emit({ kind: 'executing' });
            }
            break;
          }

          case 'execution_success':
            runningNode = undefined;
            runningValue = undefined;
            runningMax = undefined;
            finishedNodes = totalNodes ?? finishedNodes;
            emit({ kind: 'done' });
            finish(true);
            break;

          case 'progress':
            runningNode = String(data.node ?? '') || runningNode;
            runningValue = Number(data.value ?? 0);
            runningMax = Number(data.max ?? 0);
            emit({ kind: 'step' });
            break;

          case 'progress_state': {
            const nodes = (data.nodes ?? {}) as Record<string, ProgressStateNode>;
            const values = Object.values(nodes);
            finishedNodes = values.filter((n) => n.state === 'finished').length;
            seenNodes = values.length;
            const running = values.find((n) => n.state === 'running');
            if (running) {
              runningNode = running.node_id;
              runningValue = Number(running.value);
              runningMax = Number(running.max);
            } else {
              runningNode = undefined;
              runningValue = undefined;
              runningMax = undefined;
            }
            emit({ kind: 'state' });
            break;
          }

          case 'execution_error':
          case 'execution_interrupted': {
            const message =
              typeof data.exception_message === 'string' ? data.exception_message : msg.type;
            emit({ kind: 'error', message });
            finish(false, new Error(message));
            break;
          }

          default:
            break;
        }
      });
    });
  }
}

/** Pick the first SaveImage output across all nodes. */
export function pickFirstImage(entry: HistoryEntry): ExecutedOutput | null {
  for (const nodeId of Object.keys(entry.outputs)) {
    const imgs = entry.outputs[nodeId]?.images;
    if (imgs && imgs.length) return imgs[0];
  }
  return null;
}
