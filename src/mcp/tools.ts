import { basename } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { queue } from '../queue/store.js';
import { TERMINAL_STATUSES } from '../queue/types.js';
import { queueSummary } from '../queue/summary.js';
import { listGlobalTargets, getGlobalTarget, assertApiGraph } from '../process/registry.js';
import { summarize } from '../process/manifest.js';
import { describeModels } from '../models/catalog.js';
import { resolveKind, submitTask } from '../tasks/submit-service.js';
import { resolveArtifact, artifactPath } from '../tasks/result.js';
import type { StationMcpDeps } from './types.js';

/** Wrap any JSON-able value as an MCP text-content result. */
function json(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/** An ad-hoc run records its whole graph in `result.meta.stages[].workflow` for
 *  provenance. That belongs in the on-disk .meta.json sidecar, not in a tool
 *  response — it is thousands of tokens the caller already has. */
function compactResult(result: unknown): unknown {
  const r = result as { meta?: { stages?: unknown[] } } | undefined;
  if (!r || typeof r !== 'object' || !Array.isArray(r.meta?.stages)) return result;
  const stages = r.meta.stages.map((stage) => {
    const s = stage as { workflow?: unknown };
    if (s && typeof s.workflow === 'object' && s.workflow !== null) {
      return { ...s, workflow: '<inline graph — see the .meta.json sidecar>' };
    }
    return s;
  });
  return { ...r, meta: { ...r.meta, stages } };
}

/** An error result (isError flag so the client sees a failure). */
function err(message: string): { content: { type: 'text'; text: string }[]; isError: true } {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Poll a task to a terminal state (or until timeout). Cheap in-memory reads —
 *  the runner mutates the same queue object this reads. */
async function waitForTask(taskId: string, waitMs: number): Promise<void> {
  const deadline = Date.now() + Math.min(waitMs, 20 * 60_000);
  for (;;) {
    const t = queue.byId(taskId);
    if (!t || TERMINAL_STATUSES.has(t.status)) return;
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/** Build a fresh MCP server exposing the station's capabilities as tools. One is
 *  created per request in stateless mode; all state lives in the shared queue /
 *  keeper the deps point at, so per-request servers are cheap and safe. */
export function buildMcpServer(deps: StationMcpDeps): McpServer {
  const { runner, keeper, comfy, downloads, baseUrl } = deps;
  const server = new McpServer(
    { name: 'comfy-station', version: '1.0.0' },
    {
      instructions:
        'Local ComfyUI generation station. Submit ONE task at a time and follow it via ' +
        'get_task until done/error. list_models shows what is installed (with purpose ' +
        'annotations where known) — prefer those, but you may request others via ' +
        'download_model. Always pass a human `label` on submit. Never invent ' +
        'checkpoint/lora/sampler/node names; read list_models + object_info first.',
    },
  );

  server.registerTool(
    'health',
    {
      title: 'Station health',
      description: 'Station + ComfyUI status and queue counts.',
      inputSchema: {},
    },
    async () => {
      const s = keeper.status();
      const q = queueSummary();
      return json({ server: 'ok', comfy: s.up ? 'up' : 'down', keeper: s, url: keeper.url(), counts: q.counts });
    },
  );

  server.registerTool(
    'queue_status',
    {
      title: 'Queue status',
      description: 'What is generating now, what is queued (with ETAs) and recently finished tasks.',
      inputSchema: {},
    },
    async () => json(queueSummary()),
  );

  server.registerTool(
    'list_processes',
    {
      title: 'List processes',
      description: 'Global generation recipes: id, title, description, tags, output type. Match the user intent by description/tags before running.',
      inputSchema: {},
    },
    async () => json({ processes: listGlobalTargets().map((t) => summarize(t.manifest)) }),
  );

  server.registerTool(
    'get_process',
    {
      title: 'Get process manifest',
      description: 'Full manifest of a global process by id (params, stages, defaults).',
      inputSchema: { id: z.string().describe('process id') },
    },
    async ({ id }) => {
      const target = getGlobalTarget(id);
      if (!target) return err(`unknown process: ${id}`);
      return json(target.manifest);
    },
  );

  server.registerTool(
    'list_models',
    {
      title: 'List installed models',
      description:
        'Installed models with curated "what for" annotations (base, purpose, tags, when), plus ' +
        'available samplers/schedulers. Honor the flags: pick `preferred:true` models by default ' +
        'and route around `avoid:true` ones unless the user explicitly asks for them (e.g. images ' +
        'default to Flux, not SDXL/juggernaut). Not a limit — request others via download_model. ' +
        'Files marked catalogued:false are installed but not yet described. Use exact filenames.',
      inputSchema: {},
    },
    async () => {
      try {
        const info = await comfy.objectInfo();
        return json(describeModels(info));
      } catch (e) {
        return err(`ComfyUI object_info failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    'object_info',
    {
      title: 'ComfyUI object info',
      description: 'Node definitions from ComfyUI (class_type + input fields), for authoring workflows. Pass class_types to fetch only specific nodes — the full payload is large.',
      inputSchema: {
        class_types: z.array(z.string()).optional().describe('limit to these class_types'),
        force: z.boolean().optional().describe('bypass the cache'),
      },
    },
    async ({ class_types, force }) => {
      try {
        const info = await comfy.objectInfo(force ?? false);
        if (class_types && class_types.length) {
          const filtered: Record<string, unknown> = {};
          for (const c of class_types) if (info[c]) filtered[c] = info[c];
          return json(filtered);
        }
        return json(info);
      } catch (e) {
        return err(`ComfyUI object_info failed: ${(e as Error).message}`);
      }
    },
  );

  server.registerTool(
    'submit_task',
    {
      title: 'Submit a generation task',
      description:
        'Queue ONE generation. Provide exactly one of processId (global recipe), processPath ' +
        '(absolute path to a local process.json) or manifest (inline). Pass params and a human ' +
        'label. Set validateOnly to preflight without queuing. Then follow it with get_task.',
      inputSchema: {
        processId: z.string().optional(),
        processPath: z.string().optional(),
        manifest: z.unknown().optional(),
        params: z.record(z.string(), z.unknown()).optional(),
        label: z.string().optional().describe('short human phrase of what is being generated'),
        validateOnly: z.boolean().optional(),
      },
    },
    async ({ processId, processPath, manifest, params, label, validateOnly }) => {
      const resolved = await resolveKind({ processId, processPath, manifest });
      if (!resolved.ok) return err(resolved.error);
      const outcome = await submitTask(resolved.kind, params ?? {}, runner, { label, validateOnly });
      if (!outcome.ok) {
        return err(outcome.issues ? `${outcome.error}: ${JSON.stringify(outcome.issues)}` : outcome.error);
      }
      if (outcome.kind === 'validated') return json({ ok: true, validated: outcome.input });
      const t = outcome.task;
      return json({
        taskId: t.id,
        status: t.status,
        label: t.label,
        resourceType: t.resourceType,
        estimateMs: t.estimateMs,
        estimateSource: t.estimateSource,
      });
    },
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get task status',
      description:
        'Status and progress of a task by id. Set waitMs to block until the task reaches done/error ' +
        '(long-poll), up to that many ms. On done, `result.file` is the path ON THE STATION HOST — ' +
        'useless to a remote client. Use `result.url` (or the get_result tool) to fetch the bytes.',
      inputSchema: {
        taskId: z.string(),
        waitMs: z.number().int().nonnegative().optional().describe('block up to this long for a terminal state'),
      },
    },
    async ({ taskId, waitMs }) => {
      if (waitMs && waitMs > 0) await waitForTask(taskId, waitMs);
      const found = queue.byId(taskId);
      if (!found) return err(`task not found: ${taskId}`);

      // `origin` is restart plumbing — for run_workflow it holds the whole graph,
      // which would flood the caller's context for no benefit.
      const { origin: _origin, ...t } = found;
      if (t.status !== 'done') return json(t);

      // Decorate the artifact with how to actually retrieve it.
      const outcome = resolveArtifact(taskId);
      if (!outcome.ok) return json(t);
      const { absPath, file, bytes, mime } = outcome.artifact;
      const relPath = artifactPath(taskId, absPath);
      return json({
        ...t,
        result: {
          ...(compactResult(t.result) as object),
          file,
          bytes,
          mime,
          path: relPath,
          url: `${baseUrl}${relPath}`,
        },
      });
    },
  );

  server.registerTool(
    'get_result',
    {
      title: 'Locate a task artifact',
      description:
        'Where to fetch the file a finished task produced: file, bytes, mime, url. Bytes are NEVER ' +
        'embedded in the response — download the url yourself (curl/Invoke-WebRequest), sending the same ' +
        'Authorization header you use for MCP; loopback clients need no header. `download` is a ' +
        'ready-to-run command. Errors if the task is not done yet. A station restart prunes finished ' +
        'tasks, so keep the `url` — it keeps working after this tool can no longer find the id.',
      inputSchema: { taskId: z.string() },
    },
    async ({ taskId }) => {
      const outcome = resolveArtifact(taskId);
      if (!outcome.ok) return err(outcome.error);

      const { absPath, file, bytes, mime } = outcome.artifact;
      const relPath = artifactPath(taskId, absPath);
      const url = `${baseUrl}${relPath}`;
      return json({
        taskId,
        file,
        bytes,
        mime,
        path: relPath,
        url,
        download: `curl -H "Authorization: Bearer <STATION_TOKEN>" -o "${basename(absPath)}" "${url}"`,
      });
    },
  );

  server.registerTool(
    'run_workflow',
    {
      title: 'Run a raw ComfyUI workflow',
      description:
        'Queue an API-format ComfyUI graph directly, without authoring a process first. Use this for ' +
        'one-off runs when no recipe fits (for a repeatable recipe, author a process instead). ' +
        '`workflow` is the graph exported via "Save (API Format)" — a map of node id → {class_type, inputs}; ' +
        'the UI export (nodes[]/links[]) is rejected. `patch` overrides node inputs by dotted path, e.g. ' +
        '{"6.inputs.text": "a red apple", "3.inputs.seed": "{{seed | randomIfNull}}"}, with {{param}} ' +
        'templates filled from `params`. `pick` selects the output node (first-image | by-node:<id> | ' +
        'first-video | first-gltf | first-audio). Returns a taskId — follow it with get_task, then get_result.',
      inputSchema: {
        workflow: z.record(z.string(), z.unknown()).describe('API-format graph (node id → node)'),
        patch: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('dotted node path → value or {{template}}'),
        params: z.record(z.string(), z.unknown()).optional().describe('values for {{param}} templates in patch'),
        pick: z.string().optional().describe('output picker, default first-image'),
        output: z.enum(['image', 'video', 'model3d', 'audio', 'text']).optional(),
        label: z.string().optional().describe('short human phrase of what is being generated'),
      },
    },
    async ({ workflow, patch, params, pick, output, label }) => {
      try {
        assertApiGraph(workflow, 'workflow');
      } catch (e) {
        return err((e as Error).message);
      }

      // A one-stage manifest around the graph — everything downstream (patching,
      // templating, picking, saving, stats, retries) then works exactly as it
      // does for a real recipe.
      const manifest = {
        id: 'adhoc-workflow',
        title: label ?? 'Ad-hoc workflow',
        description: 'Raw API-format workflow submitted via run_workflow.',
        scope: 'local' as const,
        output: output ?? ('image' as const),
        stages: [
          { id: 'run', kind: 'comfy-workflow' as const, workflow, patch: patch ?? {}, pick: pick ?? 'first-image' },
        ],
        save: { dir: 'outputs/adhoc', name: 'adhoc_{{timestamp}}.{{ext}}' },
      };

      const resolved = await resolveKind({ manifest });
      if (!resolved.ok) return err(resolved.error);
      const outcome = await submitTask(resolved.kind, params ?? {}, runner, { label });
      if (!outcome.ok) {
        return err(outcome.issues ? `${outcome.error}: ${JSON.stringify(outcome.issues)}` : outcome.error);
      }
      if (outcome.kind === 'validated') return json({ ok: true, validated: outcome.input });
      const t = outcome.task;
      return json({
        taskId: t.id,
        status: t.status,
        label: t.label,
        resourceType: t.resourceType,
        estimateMs: t.estimateMs,
        estimateSource: t.estimateSource,
      });
    },
  );

  server.registerTool(
    'cancel_task',
    {
      title: 'Cancel a task',
      description: 'Cancel a queued or running task by id.',
      inputSchema: { taskId: z.string() },
    },
    async ({ taskId }) => {
      const t = queue.byId(taskId);
      if (!t) return err(`task not found: ${taskId}`);
      if (TERMINAL_STATUSES.has(t.status)) return err(`task is ${t.status}`);
      return json({ ok: runner.cancel(taskId) });
    },
  );

  server.registerTool(
    'clear_queue',
    {
      title: 'Clear the queue',
      description: 'Abort the active task and drop everything queued. Use to wipe a runaway/flooded queue.',
      inputSchema: {},
    },
    async () => json({ ok: true, removed: runner.clearAll() }),
  );

  server.registerTool(
    'download_model',
    {
      title: 'Download a model',
      description:
        'Fetch a new model from a direct URL (HuggingFace resolve link, Civitai download link, …) ' +
        'into ComfyUI\'s models/<type>/ folder — models are NOT limited to what is installed. ' +
        'Returns a downloadId immediately; poll get_download. type is the ComfyUI subfolder ' +
        '(checkpoints, diffusion_models, loras, vae, controlnet, text_encoders, clip, clip_vision, ' +
        'upscale_models, embeddings, …). token is an optional bearer for gated/private files.',
      inputSchema: {
        url: z.string().url(),
        type: z.string().describe('ComfyUI models subfolder, e.g. checkpoints, loras, diffusion_models, vae'),
        filename: z.string().optional().describe('override the saved filename'),
        token: z.string().optional().describe('bearer token for gated HuggingFace / private downloads'),
      },
    },
    async ({ url, type, filename, token }) => {
      if (!downloads.enabled) return err('downloads disabled: ComfyUI models dir is unknown');
      try {
        const s = downloads.start({ url, type, filename, token });
        return json({ downloadId: s.id, filename: s.filename, dest: s.dest, status: s.status });
      } catch (e) {
        return err((e as Error).message);
      }
    },
  );

  server.registerTool(
    'get_download',
    {
      title: 'Download status',
      description: 'Progress of a model download by id (status, bytesDownloaded, totalBytes). Omit id to list all.',
      inputSchema: { id: z.string().optional() },
    },
    async ({ id }) => {
      if (!id) return json({ downloads: downloads.list() });
      const s = downloads.get(id);
      if (!s) return err(`download not found: ${id}`);
      return json(s);
    },
  );

  return server;
}
