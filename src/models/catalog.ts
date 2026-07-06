import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from '../paths.js';
import { logger } from '../logger.js';
import { MODEL_KINDS, extractEnum } from '../comfy/models.js';
import type { ModelCatalog, ModelDescription } from './types.js';

const CATALOG_PATH = path.join(repoRoot, 'models.catalog.json');

let cache: { mtimeMs: number; catalog: ModelCatalog } | null = null;

/** Load models.catalog.json (cached, reloaded when the file changes on disk so
 *  edits show up without a restart). Missing/broken file → empty catalog. */
export function loadCatalog(): ModelCatalog {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(CATALOG_PATH);
  } catch {
    return {};
  }
  if (cache && cache.mtimeMs === stat.mtimeMs) return cache.catalog;
  try {
    const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8')) as ModelCatalog;
    // Drop the leading "_note"-style meta keys (any key starting with "_").
    const catalog: ModelCatalog = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k.startsWith('_')) continue;
      if (v && typeof v === 'object') catalog[k] = v as ModelCatalog[string];
    }
    cache = { mtimeMs: stat.mtimeMs, catalog };
    return catalog;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'models.catalog.json is invalid — ignoring');
    return {};
  }
}

/** Merge the live installed models (from /object_info) with the curated catalog.
 *  File kinds return [{ file, catalogued, ...annotation }]; choice kinds
 *  (samplers/schedulers) return plain string lists. Installed files with no
 *  catalog entry come back `catalogued: false` — usable, just undescribed. */
export function describeModels(objectInfo: Record<string, unknown>): {
  models: Record<string, ModelDescription[]>;
  choices: Record<string, string[]>;
  uncatalogued: { kind: string; file: string }[];
} {
  const catalog = loadCatalog();
  const models: Record<string, ModelDescription[]> = {};
  const choices: Record<string, string[]> = {};
  const uncatalogued: { kind: string; file: string }[] = [];

  for (const { key, className, field, file } of MODEL_KINDS) {
    const list = extractEnum(objectInfo, className, field);
    if (!file) {
      choices[key] = list;
      continue;
    }
    const kindCatalog = catalog[key] ?? {};
    models[key] = list.map((f) => {
      const entry = kindCatalog[f];
      if (!entry) uncatalogued.push({ kind: key, file: f });
      return { file: f, catalogued: !!entry, ...(entry ?? {}) };
    });
  }
  return { models, choices, uncatalogued };
}
