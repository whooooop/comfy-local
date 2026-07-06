import fs from 'node:fs';
import path from 'node:path';
import { statsFile, runtimeDir } from '../paths.js';
import { logger } from '../logger.js';
import { writeJsonAtomic } from './atomic-write.js';
import type { ResourceType, TaskMeta } from './types.js';

/** Cold-start duration guesses (ms) per resource type — used until we've
 *  measured real runs. Video/3D are deliberately large. */
export const DEFAULT_DURATION_MS: Record<ResourceType, number> = {
  text: 15_000,
  image: 30_000,
  audio: 60_000,
  video: 300_000,
  model3d: 360_000,
};

/** Per-bucket running aggregate (Welford). Short by design — no labels, just
 *  what affects duration: type, size, model, and timing. */
interface StatsBucket {
  resourceType: ResourceType;
  n: number;
  meanMs: number;
  /** Welford sum of squared deltas — yields std without keeping raw samples. */
  m2: number;
  lastMs: number;
  minMs: number;
  maxMs: number;
  updatedAt: string;
}

interface StatsFileShape {
  version: 1;
  buckets: Record<string, StatsBucket>;
}

const EMPTY: StatsFileShape = { version: 1, buckets: {} };

/** Coarse size signature for bucketing (frames bucket separates video). */
export function sizeKey(meta?: TaskMeta): string {
  if (!meta) return 'na';
  if (meta.frames) return `${meta.width ?? '?'}x${meta.height ?? '?'}@${meta.frames}`;
  if (meta.width || meta.height) return `${meta.width ?? '?'}x${meta.height ?? '?'}`;
  return 'na';
}

function bucketKey(kind: string, meta?: TaskMeta): string {
  return `${kind}__${sizeKey(meta)}__${meta?.model ?? 'na'}`;
}

export interface DurationEstimate {
  ms: number;
  source: 'stats' | 'default';
  samples: number;
}

export class StatsStore {
  private data: StatsFileShape = EMPTY;

  load(): void {
    if (!fs.existsSync(statsFile)) {
      this.data = { version: 1, buckets: {} };
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(statsFile, 'utf8')) as StatsFileShape;
      if (parsed.version !== 1 || typeof parsed.buckets !== 'object' || !parsed.buckets) {
        throw new Error('unexpected stats.json shape');
      }
      this.data = parsed;
    } catch (err) {
      const corruptPath = path.join(
        runtimeDir,
        `stats.json.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`,
      );
      try { fs.renameSync(statsFile, corruptPath); } catch { /* ignore */ }
      logger.error(
        { err: (err as Error).message, corruptPath },
        'stats.json corrupt — moved aside, starting fresh',
      );
      this.data = { version: 1, buckets: {} };
    }
  }

  /** Fold one observed duration into its bucket (Welford online mean/variance). */
  record(input: { kind: string; resourceType: ResourceType; meta?: TaskMeta }, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const key = bucketKey(input.kind, input.meta);
    const b = this.data.buckets[key];
    if (!b) {
      this.data.buckets[key] = {
        resourceType: input.resourceType,
        n: 1,
        meanMs: durationMs,
        m2: 0,
        lastMs: durationMs,
        minMs: durationMs,
        maxMs: durationMs,
        updatedAt: new Date().toISOString(),
      };
    } else {
      const n1 = b.n + 1;
      const delta = durationMs - b.meanMs;
      b.meanMs += delta / n1;
      b.m2 += delta * (durationMs - b.meanMs);
      b.n = n1;
      b.lastMs = durationMs;
      b.minMs = Math.min(b.minMs, durationMs);
      b.maxMs = Math.max(b.maxMs, durationMs);
      b.updatedAt = new Date().toISOString();
    }
    void this.persist();
  }

  /** Best available duration estimate: exact bucket → same-kind aggregate →
   *  same-resourceType aggregate → cold-start default. */
  estimate(input: { kind: string; resourceType: ResourceType; meta?: TaskMeta }): DurationEstimate {
    const exact = this.data.buckets[bucketKey(input.kind, input.meta)];
    if (exact && exact.n > 0) return { ms: Math.round(exact.meanMs), source: 'stats', samples: exact.n };

    const byKind = this.weightedMean((k) => k.startsWith(`${input.kind}__`));
    if (byKind) return { ms: Math.round(byKind.mean), source: 'stats', samples: byKind.n };

    const byType = this.weightedMean((_, b) => b.resourceType === input.resourceType);
    if (byType) return { ms: Math.round(byType.mean), source: 'stats', samples: byType.n };

    return { ms: DEFAULT_DURATION_MS[input.resourceType] ?? DEFAULT_DURATION_MS.image, source: 'default', samples: 0 };
  }

  /** Std-dev (ms) for the exact bucket, if we have ≥2 samples. */
  stdDev(input: { kind: string; meta?: TaskMeta }): number | undefined {
    const b = this.data.buckets[bucketKey(input.kind, input.meta)];
    if (!b || b.n < 2) return undefined;
    return Math.sqrt(b.m2 / (b.n - 1));
  }

  private weightedMean(
    pred: (key: string, b: StatsBucket) => boolean,
  ): { mean: number; n: number } | null {
    let totalN = 0;
    let acc = 0;
    for (const [key, b] of Object.entries(this.data.buckets)) {
      if (!pred(key, b)) continue;
      totalN += b.n;
      acc += b.meanMs * b.n;
    }
    if (totalN === 0) return null;
    return { mean: acc / totalN, n: totalN };
  }

  private writing: Promise<void> = Promise.resolve();

  private persist(): Promise<void> {
    this.writing = this.writing
      .then(() => writeJsonAtomic(statsFile, this.data))
      .catch((err) => logger.error({ err: (err as Error).message }, 'stats persist failed'));
    return this.writing;
  }
}

export const stats = new StatsStore();
