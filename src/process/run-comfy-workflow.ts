import fs from 'node:fs/promises';
import path from 'node:path';
import {
  pickFirstImage,
  type ComfyPromptGraph,
  type ExecutedOutput,
  type GenerationProgress,
  type HistoryEntry,
} from '../comfy/client.js';
import { repoRoot } from '../paths.js';
import type { PipelineContext } from './types.js';

export interface RunComfyWorkflowParams {
  /** Absolute path (or repo-relative) to an API-format workflow JSON. Omit when
   *  passing `graph` directly. */
  workflowPath?: string;
  /** An already-loaded API-format graph. Takes precedence over `workflowPath`;
   *  used by ad-hoc submissions that never touch disk. */
  graph?: ComfyPromptGraph;
  /** Pure function that returns a patched copy of the graph. */
  patch(graph: ComfyPromptGraph): ComfyPromptGraph;
  /** Phase label for progress reporting (e.g. 'generate', 'upscale'). */
  phaseLabel: string;
  /** Phase fraction in the overall pipeline progress (0..100). */
  phaseStartPct: number;
  phaseEndPct: number;
  /** Custom output picker; default = pickFirstImage. */
  pickOutput?: (entry: HistoryEntry, graph: ComfyPromptGraph) => ExecutedOutput | null;
  timeoutMs?: number;
}

function computeOverallPct(p: GenerationProgress): number {
  if (p.kind === 'done') return 100;
  const total = p.totalNodes ?? p.seenNodes;
  if (!total || total <= 0) return 0;
  const done = p.finishedNodes ?? 0;
  const frac = p.value && p.max && p.max > 0 ? p.value / p.max : 0;
  return Math.min(100, ((done + frac) / total) * 100);
}

/** One end-to-end ComfyUI step: read workflow → patch → submit → watch → fetch.
 *  Reports progress through ctx.emit, mapped into [phaseStartPct..phaseEndPct]. */
export async function runComfyWorkflow(
  ctx: PipelineContext,
  params: RunComfyWorkflowParams,
): Promise<Buffer> {
  ctx.cancel.throwIfCancelled();
  const source = params.workflowPath ?? '<inline workflow>';
  let graphRaw: ComfyPromptGraph;
  if (params.graph) {
    graphRaw = params.graph;
  } else if (params.workflowPath) {
    const absWorkflow = path.isAbsolute(params.workflowPath)
      ? params.workflowPath
      : path.join(repoRoot, params.workflowPath);
    try {
      graphRaw = JSON.parse(await fs.readFile(absWorkflow, 'utf8')) as ComfyPromptGraph;
    } catch (err) {
      throw new Error(`Failed to read workflow ${params.workflowPath}: ${(err as Error).message}`);
    }
  } else {
    throw new Error('runComfyWorkflow: neither workflowPath nor graph was given');
  }
  const graph = params.patch(graphRaw);
  const totalNodes = Object.keys(graph).length;

  const submit = await ctx.comfy.submitPrompt(graph);
  ctx.setCurrentPromptId(submit.prompt_id);
  ctx.cancel.throwIfCancelled();

  await ctx.comfy.watchPrompt(
    submit.prompt_id,
    (p) => {
      const inner = computeOverallPct(p);
      const overall =
        params.phaseStartPct + (params.phaseEndPct - params.phaseStartPct) * (inner / 100);
      ctx.emit({
        phase: params.phaseLabel,
        pct: overall,
        nodes:
          p.totalNodes != null
            ? { finished: p.finishedNodes ?? 0, total: p.totalNodes }
            : p.seenNodes != null
              ? { finished: p.finishedNodes ?? 0, total: p.seenNodes }
              : undefined,
        nodeProgress:
          p.node || p.value !== undefined
            ? { node: p.node, value: p.value, max: p.max }
            : undefined,
        message: p.kind,
      });
    },
    { totalNodes, signal: ctx.cancel.signal(), timeoutMs: params.timeoutMs },
  );

  ctx.setCurrentPromptId(undefined);
  ctx.cancel.throwIfCancelled();

  // ComfyUI race: WS sends 'executing(node=null)' = "pipeline done" before the
  // /history endpoint commits the result. Calling getHistory immediately returns
  // null ~5% of the time (especially for short workflows). Poll up to 30s with
  // exponential backoff (200/400/800/1600/3200ms). This is NOT the workflow
  // timeout (that already elapsed in watchPrompt) — it's Comfy's disk/json
  // commit latency.
  let history: HistoryEntry | null = null;
  const deadline = Date.now() + 30_000;
  let delay = 200;
  while (Date.now() < deadline) {
    history = await ctx.comfy.getHistory(submit.prompt_id);
    if (history) break;
    ctx.cancel.throwIfCancelled();
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 3200);
  }
  if (!history) throw new Error(`Empty history after ${source} (polled 30s)`);
  const out = (params.pickOutput ?? pickFirstImage)(history, graph);
  if (!out) throw new Error(`No output found in ${source}`);
  return ctx.comfy.fetchOutput(out);
}
