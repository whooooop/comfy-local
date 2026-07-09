import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { abs, toRepoRelative } from '../paths.js';
import { applyPatch } from '../comfy/workflow-patch.js';
import type { ComfyPromptGraph } from '../comfy/client.js';
import type { PipelineContext } from './types.js';
import type { ProcessManifest } from './manifest.js';
import { getPicker } from './pickers.js';
import { runComfyWorkflow } from './run-comfy-workflow.js';
import { saveAssetAtomic, writeMetaSidecar, extForOutput } from './save.js';
import {
  resolvePatchMap,
  resolveTemplate,
  isStageRef,
  type TemplateContext,
} from './template.js';

/** A manifest plus where it lives on disk. Workflow filenames in stages are
 *  resolved relative to `processDir`. */
export interface ManifestTarget {
  manifest: ProcessManifest;
  /** Absolute dir containing process.json + workflow files. */
  processDir: string;
  /** Where the manifest came from, for provenance. */
  source: 'global' | 'local' | 'inline';
  /** Absolute path to process.json (omitted for inline). */
  manifestPath?: string;
}

export interface ManifestResult {
  file: string;
  bytes: number;
  meta: Record<string, unknown>;
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/** Run a declarative manifest end-to-end. If the process dir contains a
 *  `process.ts` exporting `run(input, ctx)`, that escape-hatch is used instead
 *  of interpreting `stages`. */
export async function executeManifest(
  target: ManifestTarget,
  input: Record<string, unknown>,
  ctx: PipelineContext,
): Promise<ManifestResult> {
  const { manifest, processDir } = target;

  // ---- Escape hatch: process.ts overrides declarative interpretation -------
  const tsHook = path.join(processDir, 'process.ts');
  if (fs.existsSync(tsHook)) {
    const mod = (await import(pathToFileURL(tsHook).href)) as {
      run?: (input: unknown, ctx: PipelineContext) => Promise<ManifestResult>;
    };
    if (typeof mod.run === 'function') {
      ctx.logger.info({ tsHook }, 'process: delegating to process.ts escape-hatch');
      return mod.run(input, ctx);
    }
  }

  const tctx: TemplateContext = {
    processId: manifest.id,
    timestamp: stamp(new Date()),
    randomCache: new Map(),
  };

  const stageOutputs = new Map<string, Buffer>();
  const uploadCache = new Map<string, string>();

  /** Upload a prior stage's output to ComfyUI and return its "subfolder/name" ref. */
  const uploadRef = async (token: string): Promise<string> => {
    if (uploadCache.has(token)) return uploadCache.get(token)!;
    const stageId = token.replace(/^@/, '');
    const buf = stageOutputs.get(stageId);
    if (!buf) {
      throw new Error(`stage ref "${token}" has no output (stage not run or produced nothing)`);
    }
    const isVideo = manifest.output === 'video';
    const fname = `${ctx.taskId}_${stageId}.${isVideo ? 'mp4' : 'png'}`;
    const up = isVideo
      ? await ctx.comfy.uploadVideo(buf, fname)
      : await ctx.comfy.uploadImage(buf, fname);
    const ref = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
    uploadCache.set(token, ref);
    return ref;
  };

  const n = manifest.stages.length;
  for (let i = 0; i < n; i++) {
    const stage = manifest.stages[i];
    ctx.cancel.throwIfCancelled();
    const phaseStartPct = (i / n) * 100;
    const phaseEndPct = ((i + 1) / n) * 100;

    // Resolve templates, then resolve any stage refs into uploaded file refs.
    const resolved = resolvePatchMap(stage.patch, input, tctx);
    for (const [key, value] of Object.entries(resolved)) {
      if (!isStageRef(value)) continue;
      const token = value === '@input' ? stage.input : value;
      if (!token) {
        throw new Error(`stage "${stage.id}" patch uses "@input" but has no "input" field`);
      }
      resolved[key] = await uploadRef(token);
    }

    // A stage's workflow is either a file next to process.json, or an inline
    // API graph (ad-hoc submissions have no process dir to read from).
    const isFile = typeof stage.workflow === 'string';
    const buf = await runComfyWorkflow(ctx, {
      workflowPath: isFile ? path.join(processDir, stage.workflow as string) : undefined,
      graph: isFile ? undefined : (stage.workflow as ComfyPromptGraph),
      patch: (g: ComfyPromptGraph) => applyPatch(g, resolved),
      phaseLabel: stage.id,
      phaseStartPct,
      phaseEndPct,
      pickOutput: getPicker(stage.pick),
      timeoutMs: stage.timeoutMs,
    });
    stageOutputs.set(stage.id, buf);
  }

  // ---- Save final output + provenance sidecar ------------------------------
  const fromStage = manifest.save.from
    ? manifest.save.from.replace(/^@/, '')
    : manifest.stages[n - 1].id;
  const finalBuf = stageOutputs.get(fromStage);
  if (!finalBuf) throw new Error(`save.from "@${fromStage}" produced no output`);

  const ext = extForOutput(manifest.output);
  const saveCtx: TemplateContext = { ...tctx, ext };
  const dir = resolveTemplate(manifest.save.dir, input, saveCtx);
  const name = resolveTemplate(manifest.save.name, input, saveCtx);
  const absPath = abs(path.join(dir, name));
  await saveAssetAtomic(absPath, finalBuf);

  const meta: Record<string, unknown> = {
    process: manifest.id,
    title: manifest.title,
    scope: manifest.scope,
    source: target.source,
    output: manifest.output,
    params: input,
    seeds: Object.fromEntries(tctx.randomCache ?? new Map()),
    stages: manifest.stages.map((s) => ({ id: s.id, workflow: s.workflow, pick: s.pick })),
    manifestPath: target.manifestPath,
    bytes: finalBuf.length,
    savedAt: new Date().toISOString(),
    taskId: ctx.taskId,
  };
  await writeMetaSidecar(absPath, meta);

  ctx.emit({ phase: 'done', pct: 100 });
  return { file: toRepoRelative(absPath), bytes: finalBuf.length, meta };
}
