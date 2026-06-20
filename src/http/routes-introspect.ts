import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ComfyClient } from '../comfy/client.js';
import { outputsDir, processesDir, workflowsDir, toRepoRelative } from '../paths.js';
import { logger } from '../logger.js';

/** Pull an enum list out of /object_info: objectInfo[class].input.required[field][0]. */
function extractEnum(
  objectInfo: Record<string, unknown>,
  className: string,
  field: string,
): string[] {
  const node = objectInfo[className] as
    | { input?: { required?: Record<string, unknown> } }
    | undefined;
  const spec = node?.input?.required?.[field];
  if (Array.isArray(spec) && Array.isArray(spec[0])) {
    return (spec[0] as unknown[]).filter((v): v is string => typeof v === 'string');
  }
  return [];
}

/** Read all <name>.workflow.json sidecars directly under `dir` (one level) and
 *  under `dir`/<sub>/ for process folders. */
async function readSidecars(dir: string, scope: 'global' | 'local'): Promise<unknown[]> {
  if (!fs.existsSync(dir)) return [];
  const out: unknown[] = [];
  const visit = async (d: string): Promise<void> => {
    const entries = await fsp.readdir(d, { withFileTypes: true });
    for (const ent of entries) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        await visit(p);
      } else if (ent.name.endsWith('.workflow.json')) {
        try {
          const obj = JSON.parse(await fsp.readFile(p, 'utf8')) as Record<string, unknown>;
          out.push({ ...obj, scope, path: p });
        } catch (err) {
          logger.warn({ p, err: (err as Error).message }, 'bad workflow sidecar — skipping');
        }
      }
    }
  };
  await visit(dir);
  return out;
}

export function registerIntrospectRoutes(app: FastifyInstance, comfy: ComfyClient): void {
  // Parsed model lists from /object_info — "what models are installed".
  app.get('/api/models', async (_req, reply) => {
    let info: Record<string, unknown>;
    try {
      info = await comfy.objectInfo();
    } catch (err) {
      return reply.code(502).send({ error: `ComfyUI object_info failed: ${(err as Error).message}` });
    }
    return {
      checkpoints: extractEnum(info, 'CheckpointLoaderSimple', 'ckpt_name'),
      loras: extractEnum(info, 'LoraLoader', 'lora_name'),
      vaes: extractEnum(info, 'VAELoader', 'vae_name'),
      samplers: extractEnum(info, 'KSampler', 'sampler_name'),
      schedulers: extractEnum(info, 'KSampler', 'scheduler'),
      upscale_models: extractEnum(info, 'UpscaleModelLoader', 'model_name'),
    };
  });

  // Raw /object_info passthrough (cached) — for authoring workflows.
  app.get<{ Querystring: { force?: string } }>('/api/object-info', async (req, reply) => {
    try {
      return await comfy.objectInfo(req.query.force === 'true');
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  // Workflow metadata from sidecars: global (+ local with ?projectDir=<abs>).
  app.get<{ Querystring: { projectDir?: string } }>('/api/workflows', async (req) => {
    const globals = [
      ...(await readSidecars(processesDir, 'global')),
      ...(await readSidecars(workflowsDir, 'global')),
    ];
    let locals: unknown[] = [];
    if (req.query.projectDir && path.isAbsolute(req.query.projectDir)) {
      const comfyDir = path.join(req.query.projectDir, '.comfy');
      locals = await readSidecars(comfyDir, 'local');
    }
    return { workflows: [...globals, ...locals] };
  });

  // Generated artifacts + their .meta.json provenance.
  app.get('/api/outputs', async () => {
    if (!fs.existsSync(outputsDir)) return { outputs: [] };
    const outputs: unknown[] = [];
    const visit = async (d: string): Promise<void> => {
      const entries = await fsp.readdir(d, { withFileTypes: true });
      for (const ent of entries) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) {
          await visit(p);
        } else if (!ent.name.endsWith('.meta.json') && !ent.name.endsWith('.tmp')) {
          const metaPath = `${p}.meta.json`;
          let meta: unknown = null;
          if (fs.existsSync(metaPath)) {
            try {
              meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
            } catch {
              meta = null;
            }
          }
          const stat = await fsp.stat(p);
          outputs.push({ file: toRepoRelative(p), bytes: stat.size, mtime: stat.mtime.toISOString(), meta });
        }
      }
    };
    await visit(outputsDir);
    outputs.sort((a, b) =>
      String((b as { mtime: string }).mtime).localeCompare(String((a as { mtime: string }).mtime)),
    );
    return { outputs };
  });
}
