import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { processesDir, repoRoot } from '../paths.js';
import { logger } from '../logger.js';
import type { TaskOrigin } from '../queue/types.js';
import type { ComfyPromptGraph } from '../comfy/client.js';
import { findUnresolvedPaths } from '../comfy/workflow-patch.js';
import type { Pipeline } from './types.js';
import {
  ProcessManifestSchema,
  buildZodFromParams,
  type ProcessManifest,
} from './manifest.js';
import { executeManifest, type ManifestTarget, type ManifestResult } from './executor.js';

/** ---- base registry (kind → pipeline) ----------------------------------- */

const pipelines = new Map<string, Pipeline<unknown, unknown>>();
/** kind → manifest target (for introspection routes + executor). */
const targets = new Map<string, ManifestTarget>();

export function getPipeline(kind: string): Pipeline<unknown, unknown> | undefined {
  return pipelines.get(kind);
}

export function listKinds(): string[] {
  return Array.from(pipelines.keys()).sort();
}

/** Global processes only, by their natural id (for GET /api/processes). */
export function listGlobalTargets(): ManifestTarget[] {
  return Array.from(targets.values()).filter((t) => t.source === 'global');
}

export function getGlobalTarget(id: string): ManifestTarget | undefined {
  return listGlobalTargets().find((t) => t.manifest.id === id);
}

function shortHash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 8);
}

/** Compute the registry kind for a target. Global = manifest id. Local/inline
 *  are namespaced by their source path/content so identical ids in different
 *  projects don't collide. */
function kindFor(target: ManifestTarget): string {
  if (target.source === 'global') return target.manifest.id;
  if (target.manifestPath) return `${target.manifest.id}@${shortHash(target.manifestPath)}`;
  return `${target.manifest.id}@inline-${shortHash(JSON.stringify(target.manifest))}`;
}

/** ---- manifest → Pipeline adapter --------------------------------------- */

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

/** ComfyUI's /prompt endpoint only accepts API-format graphs (a map of node id →
 *  node). The UI export is a different shape (`nodes[]` + `links[]`) and fails
 *  deep inside ComfyUI with an opaque error, so reject it up front. */
export function assertApiGraph(graph: unknown, label: string): ComfyPromptGraph {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    throw new Error(`${label} is not an object (API-format graph expected)`);
  }
  if ('nodes' in (graph as object) && 'links' in (graph as object)) {
    throw new Error(`${label} is UI-format — re-export it via "Save (API Format)"`);
  }
  return graph as ComfyPromptGraph;
}

/** Read + parse a workflow graph (cached weakly per-call, no persistence). */
async function readGraph(absPath: string): Promise<ComfyPromptGraph> {
  const text = await fsp.readFile(absPath, 'utf8');
  return assertApiGraph(JSON.parse(text) as unknown, `workflow ${path.basename(absPath)}`);
}

/** Preflight: every stage workflow exists, is API-format, and every patch
 *  dotted-path resolves against the real graph. Throws a clear error otherwise.
 *  This runs BEFORE the task is queued. */
async function assertWorkflowsAndPaths(target: ManifestTarget): Promise<void> {
  const { manifest, processDir } = target;
  for (const stage of manifest.stages) {
    let graph: ComfyPromptGraph;
    let where: string;
    if (typeof stage.workflow === 'string') {
      const abs = path.join(processDir, stage.workflow);
      if (!fs.existsSync(abs)) {
        throw new Error(`stage "${stage.id}": workflow file not found: ${stage.workflow}`);
      }
      graph = await readGraph(abs);
      where = stage.workflow;
    } else {
      graph = assertApiGraph(stage.workflow, `stage "${stage.id}" workflow`);
      where = 'inline workflow';
    }
    const bad = findUnresolvedPaths(graph, stage.patch);
    if (bad.length) {
      throw new Error(
        `stage "${stage.id}" (${where}): patch paths not in workflow: ${bad.join(', ')}`,
      );
    }
  }
}

function manifestToPipeline(
  target: ManifestTarget,
  kind: string,
): Pipeline<Record<string, unknown>, ManifestResult> {
  const m = target.manifest;
  const validator = buildZodFromParams(m.params);
  return {
    kind,
    requiresComfy: m.requiresComfy ?? true,
    validateInput: (raw) => validator.parse(raw ?? {}) as Record<string, unknown>,
    conflictKey: (input) =>
      stableStringify({ kind, processPath: target.manifestPath ?? null, input }),
    preflight: async () => assertWorkflowsAndPaths(target),
    run: (input, ctx) => executeManifest(target, input, ctx),
  };
}

/** Register a target (idempotent). Returns the registry kind to enqueue under. */
export function registerTarget(target: ManifestTarget): string {
  const kind = kindFor(target);
  if (!pipelines.has(kind)) {
    pipelines.set(kind, manifestToPipeline(target, kind) as Pipeline<unknown, unknown>);
  }
  targets.set(kind, target);
  return kind;
}

export function getTargetByKind(kind: string): ManifestTarget | undefined {
  return targets.get(kind);
}

/** ---- manifest loading from disk / inline ------------------------------- */

function parseManifestText(text: string, ext: string): ProcessManifest {
  const raw = ext === '.yaml' || ext === '.yml' ? YAML.parse(text) : JSON.parse(text);
  return ProcessManifestSchema.parse(raw);
}

/** Load + validate a manifest from an absolute process.json/.yaml path. */
export async function loadManifestFromPath(
  absManifestPath: string,
  source: 'global' | 'local',
): Promise<ManifestTarget> {
  const text = await fsp.readFile(absManifestPath, 'utf8');
  const manifest = parseManifestText(text, path.extname(absManifestPath).toLowerCase());
  return { manifest, processDir: path.dirname(absManifestPath), source, manifestPath: absManifestPath };
}

/** Build a target from an inline manifest object (POST /api/tasks {manifest}).
 *  Workflow paths must be absolute or resolvable from `processDir` (cwd). */
export function loadInlineManifest(raw: unknown, processDir: string): ManifestTarget {
  const manifest = ProcessManifestSchema.parse(raw);
  return { manifest, processDir, source: 'inline' };
}

/** Re-register the pipelines that persisted tasks need, before the queue starts
 *  draining. Global origins are skipped — `discoverGlobalProcesses()` already
 *  put them back. One bad origin must not stop the others from loading. */
export async function rehydrateTargets(origins: TaskOrigin[]): Promise<number> {
  let restored = 0;
  for (const origin of origins) {
    if (origin.source === 'global') continue;
    try {
      if (origin.source === 'local') {
        if (!origin.processPath) throw new Error('local origin without processPath');
        registerTarget(await loadManifestFromPath(origin.processPath, 'local'));
      } else {
        if (!origin.manifest) throw new Error('inline origin without manifest');
        registerTarget({
          manifest: ProcessManifestSchema.parse(origin.manifest),
          processDir: origin.processDir ?? repoRoot,
          source: 'inline',
        });
      }
      restored++;
    } catch (err) {
      logger.warn(
        { source: origin.source, processPath: origin.processPath, err: (err as Error).message },
        'could not restore a task pipeline — that task will fail when requeued',
      );
    }
  }
  return restored;
}

const MANIFEST_NAMES = ['process.json', 'process.yaml', 'process.yml'];

/** Scan <station>/processes/* and register every global process by id. */
export async function discoverGlobalProcesses(): Promise<number> {
  if (!fs.existsSync(processesDir)) return 0;
  let count = 0;
  const entries = await fsp.readdir(processesDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(processesDir, ent.name);
    const manifestFile = MANIFEST_NAMES.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
    if (!manifestFile) continue;
    try {
      const target = await loadManifestFromPath(manifestFile, 'global');
      const kind = registerTarget(target);
      count++;
      logger.info({ id: target.manifest.id, kind, dir: ent.name }, 'registered process');
    } catch (err) {
      logger.error(
        { dir: ent.name, err: (err as Error).message },
        'failed to load process — skipping',
      );
    }
  }
  return count;
}
