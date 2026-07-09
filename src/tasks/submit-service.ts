import path from 'node:path';
import { z } from 'zod';
import { queue } from '../queue/store.js';
import type { ResourceType, TaskMeta, TaskOrigin } from '../queue/types.js';
import { estimateTask } from '../queue/estimate.js';
import {
  getPipeline,
  getGlobalTarget,
  getTargetByKind,
  registerTarget,
  loadManifestFromPath,
  loadInlineManifest,
} from '../process/registry.js';
import type { ManifestTarget } from '../process/executor.js';
import { bus } from '../bus.js';
import type { Runner } from '../queue/runner.js';
import { repoRoot } from '../paths.js';
import type {
  TaskSelector,
  TaskResolveOutcome,
  TaskSubmitOutcome,
  TaskSubmitOptions,
} from './types.js';

/** Resolve a selector (exactly one of processId | processPath | manifest) to a
 *  registry `kind`, registering the target on the way. Pure result, no throw. */
export async function resolveKind(sel: TaskSelector): Promise<TaskResolveOutcome> {
  const selectors = [sel.processId, sel.processPath, sel.manifest].filter(
    (v) => v !== undefined && v !== null,
  );
  if (selectors.length !== 1) {
    return { ok: false, code: 400, error: 'provide exactly one of: processId | processPath | manifest' };
  }
  try {
    if (sel.processId) {
      const target = getGlobalTarget(sel.processId);
      if (!target) return { ok: false, code: 404, error: `unknown process: ${sel.processId}` };
      return { ok: true, kind: registerTarget(target), target };
    }
    if (sel.processPath) {
      if (!path.isAbsolute(sel.processPath)) {
        return { ok: false, code: 400, error: 'processPath must be an absolute path' };
      }
      const target = await loadManifestFromPath(sel.processPath, 'local');
      return { ok: true, kind: registerTarget(target), target };
    }
    // inline manifest — workflow paths resolve from repoRoot unless absolute.
    const target = loadInlineManifest(sel.manifest, repoRoot);
    return { ok: true, kind: registerTarget(target), target };
  } catch (err) {
    if (err instanceof z.ZodError) {
      return { ok: false, code: 400, error: `invalid manifest: ${err.issues.map((i) => i.message).join('; ')}` };
    }
    return { ok: false, code: 400, error: (err as Error).message };
  }
}

/** Pull the light, duration-relevant facts out of a validated input + manifest:
 *  resource type (from manifest.output), size and model. No prompt text. */
function deriveResourceFacts(
  target: ManifestTarget | undefined,
  input: Record<string, unknown>,
): { resourceType: ResourceType; meta: TaskMeta } {
  const resourceType = (target?.manifest.output ?? 'image') as ResourceType;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  const meta: TaskMeta = {};
  const width = num(input.width) ?? num(input.w);
  const height = num(input.height) ?? num(input.h);
  const frames = num(input.frames) ?? num(input.length) ?? num(input.num_frames);
  if (width !== undefined) meta.width = width;
  if (height !== undefined) meta.height = height;
  if (frames !== undefined) meta.frames = frames;
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string' && /ckpt|checkpoint|model|unet/i.test(k)) {
      meta.model = v;
      break;
    }
  }
  return { resourceType, meta };
}

/** The minimum needed to re-register this pipeline after a restart. Globals are
 *  rediscovered from `processes/`, so their id suffices; local ones are re-read
 *  from disk; an inline manifest has nowhere else to live, so it is stored. */
function originFor(target: ManifestTarget): TaskOrigin {
  if (target.source === 'global') {
    return { source: 'global', processId: target.manifest.id };
  }
  if (target.source === 'local') {
    return { source: 'local', processPath: target.manifestPath, processDir: target.processDir };
  }
  return { source: 'inline', manifest: target.manifest, processDir: target.processDir };
}

/** Best-effort human label for the queue view. */
function deriveLabel(
  explicit: string | undefined,
  target: ManifestTarget | undefined,
  input: Record<string, unknown>,
): string | undefined {
  if (explicit && explicit.trim()) return explicit.trim().slice(0, 120);
  const title = target?.manifest.title;
  const prompt = typeof input.prompt === 'string' ? input.prompt : undefined;
  if (title && prompt) return `${title}: ${prompt}`.slice(0, 120);
  return (prompt ?? title)?.slice(0, 120);
}

/** Validate params + preflight; optionally enqueue. Shared by the HTTP routes
 *  and the MCP tools — the single source of truth for "run this". */
export async function submitTask(
  kind: string,
  params: unknown,
  runner: Runner,
  opts: TaskSubmitOptions = {},
): Promise<TaskSubmitOutcome> {
  const pipeline = getPipeline(kind);
  if (!pipeline) return { ok: false, code: 404, error: `unknown pipeline: ${kind}` };

  let input: Record<string, unknown>;
  try {
    input = pipeline.validateInput(params ?? {}) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof z.ZodError) {
      return { ok: false, code: 400, error: 'invalid input', issues: err.issues };
    }
    return { ok: false, code: 400, error: (err as Error).message };
  }

  if (pipeline.preflight) {
    try {
      await pipeline.preflight(input, { repoRoot });
    } catch (err) {
      return { ok: false, code: 400, error: (err as Error).message };
    }
  }

  if (opts.validateOnly) {
    return { ok: true, kind: 'validated', input };
  }

  const conflictKey = pipeline.conflictKey?.(input) ?? JSON.stringify(input);
  if (queue.hasNonTerminalWithKey(kind, conflictKey)) {
    return { ok: false, code: 409, error: 'task already in progress' };
  }

  const target = getTargetByKind(kind);
  const { resourceType, meta } = deriveResourceFacts(target, input);
  const label = deriveLabel(opts.label, target, input);
  const est = estimateTask({ kind, resourceType, meta });

  const task = queue.add({
    kind,
    input,
    conflictKey,
    label,
    resourceType,
    meta,
    estimateMs: est.ms,
    estimateSource: est.source,
    origin: target ? originFor(target) : undefined,
  });
  bus.emit({ type: 'task-queued', taskId: task.id, payload: task });
  runner.notifyEnqueue();
  return { ok: true, kind: 'queued', task };
}
