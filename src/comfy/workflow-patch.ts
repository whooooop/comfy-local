/** Generic patching over an API-format ComfyUI graph. Replaces the typed
 *  per-domain patch functions from tinywins with a single dotted-path patcher
 *  driven by the process manifest. */

export type ComfyPromptGraph = Record<string, ComfyApiNode>;
export interface ComfyApiNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

/** ComfyUI seeds are uint64; JSON.number is safe to 2^53. 15 digits is plenty. */
export function randomSeed(): number {
  return Math.floor(Math.random() * 1e15);
}

/** Force every `seed`/`noise_seed` field in the graph to `seed`. */
export function applySeed(graph: ComfyPromptGraph, seed: number): void {
  for (const id of Object.keys(graph)) {
    const node = graph[id];
    if (!node?.inputs) continue;
    if (typeof node.inputs.seed === 'number' || typeof node.inputs.seed === 'string') {
      node.inputs.seed = seed;
    }
    if (typeof node.inputs.noise_seed === 'number' || typeof node.inputs.noise_seed === 'string') {
      node.inputs.noise_seed = seed;
    }
  }
}

export class PatchPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchPathError';
  }
}

/** Set a value at a dotted path inside the graph, e.g. "6.inputs.text".
 *  Every path segment except the last must already exist (we patch existing
 *  workflow fields, we don't create new nodes). The leaf is always assigned. */
function setByPath(graph: ComfyPromptGraph, dottedPath: string, value: unknown): void {
  const parts = dottedPath.split('.');
  if (parts.length < 2) {
    throw new PatchPathError(`patch path "${dottedPath}" must address at least node.field`);
  }
  let cur: Record<string, unknown> = graph as unknown as Record<string, unknown>;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    const next = cur[seg];
    if (next === undefined || next === null || typeof next !== 'object') {
      const where = parts.slice(0, i + 1).join('.');
      throw new PatchPathError(
        `patch path "${dottedPath}" does not resolve: "${where}" is missing in the workflow graph`,
      );
    }
    cur = next as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

/** Apply a dotted-path patch map to a clone of `graph`. Throws PatchPathError
 *  if any node id / field path is absent — this is the manifest-vs-workflow
 *  validation used by preflight. Returns the patched clone. */
export function applyPatch(
  graph: ComfyPromptGraph,
  patchMap: Record<string, unknown>,
): ComfyPromptGraph {
  const out = structuredClone(graph);
  for (const [dottedPath, value] of Object.entries(patchMap)) {
    setByPath(out, dottedPath, value);
  }
  return out;
}

/** Validate that every patch path resolves against `graph` WITHOUT mutating it.
 *  Used by preflight / validateOnly. Returns the list of unresolved paths. */
export function findUnresolvedPaths(
  graph: ComfyPromptGraph,
  patchMap: Record<string, unknown>,
): string[] {
  const bad: string[] = [];
  const probe = structuredClone(graph);
  for (const dottedPath of Object.keys(patchMap)) {
    try {
      // assigning a probe value is harmless on the clone
      setByPath(probe, dottedPath, probe);
    } catch {
      bad.push(dottedPath);
    }
  }
  return bad;
}
