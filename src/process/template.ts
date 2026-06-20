import { randomSeed } from '../comfy/workflow-patch.js';

/** Context for special tokens available in every template. */
export interface TemplateContext {
  processId: string;
  /** Filled in lazily for save templates; "" elsewhere. */
  ext?: string;
  /** Stable per-run timestamp like 20260620-141530. */
  timestamp: string;
  /** Per-run memo so `{{seed | randomIfNull}}` resolves to the SAME value
   *  everywhere it appears (multiple nodes must share one seed). Keyed by token. */
  randomCache?: Map<string, unknown>;
}

/** A patch value that is a pure stage reference ("@generate" / "@input") is
 *  returned untouched so the executor can resolve it to an uploaded file ref. */
export function isStageRef(value: unknown): value is string {
  return typeof value === 'string' && /^@[a-z0-9-_]+$/i.test(value.trim());
}

const TOKEN_RE = /\{\{\s*([^}|]+?)\s*(?:\|\s*([^}]+?)\s*)?\}\}/g;

function applyFilter(
  value: unknown,
  filter: string,
  tokenKey: string,
  ctx: TemplateContext,
): unknown {
  const [name, arg] = filter.split(':').map((s) => s.trim());
  switch (name) {
    case 'randomIfNull': {
      if (value !== null && value !== undefined && value !== '') return value;
      const cache = ctx.randomCache;
      if (cache) {
        if (cache.has(tokenKey)) return cache.get(tokenKey);
        const seed = randomSeed();
        cache.set(tokenKey, seed);
        return seed;
      }
      return randomSeed();
    }
    case 'default':
      return value === null || value === undefined || value === '' ? arg ?? '' : value;
    default:
      return value;
  }
}

function lookup(name: string, params: Record<string, unknown>, ctx: TemplateContext): unknown {
  if (name === 'processId') return ctx.processId;
  if (name === 'timestamp') return ctx.timestamp;
  if (name === 'ext') return ctx.ext ?? '';
  return params[name];
}

/** Resolve a single template value. If the whole string is exactly one token,
 *  the typed value is returned (number/boolean preserved). Otherwise tokens are
 *  interpolated into a string. */
export function resolveValue(
  raw: unknown,
  params: Record<string, unknown>,
  ctx: TemplateContext,
): unknown {
  if (typeof raw !== 'string') return raw;

  // Whole-string single token → preserve the underlying type.
  const whole = raw.match(/^\{\{\s*([^}|]+?)\s*(?:\|\s*([^}]+?)\s*)?\}\}$/);
  if (whole) {
    const key = whole[1].trim();
    let v = lookup(key, params, ctx);
    if (whole[2]) v = applyFilter(v, whole[2], key, ctx);
    return v;
  }

  // Mixed string → interpolate, coercing each token to string.
  return raw.replace(TOKEN_RE, (_m, name: string, filter?: string) => {
    const key = name.trim();
    let v = lookup(key, params, ctx);
    if (filter) v = applyFilter(v, filter.trim(), key, ctx);
    return v === null || v === undefined ? '' : String(v);
  });
}

/** Resolve a whole patch map. Stage refs ("@stage") pass through untouched —
 *  the executor replaces them with uploaded file refs. */
export function resolvePatchMap(
  patchMap: Record<string, unknown>,
  params: Record<string, unknown>,
  ctx: TemplateContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patchMap)) {
    out[key] = isStageRef(value) ? value : resolveValue(value, params, ctx);
  }
  return out;
}

/** Resolve a plain string template (for save.dir / save.name). */
export function resolveTemplate(
  raw: string,
  params: Record<string, unknown>,
  ctx: TemplateContext,
): string {
  return String(resolveValue(raw, params, ctx));
}
