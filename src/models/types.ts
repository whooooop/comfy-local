/** A curated annotation for one installed model file: what it is and when to
 *  reach for it. Purely advisory — the station never restricts model choice. */
export interface ModelCatalogEntry {
  /** Base architecture / family, e.g. "SDXL", "SD1.5", "Flux", "Wan2.2", "Hunyuan3D". */
  base?: string;
  /** One-line description of what this model does / is good for. */
  purpose?: string;
  /** RU+EN intent synonyms for matching a request to this model. */
  tags?: string[];
  /** Rough VRAM footprint in GB, when known. */
  vramGb?: number;
  /** When to prefer it over alternatives (short note). */
  when?: string;
  /** Reach for this first — a preferred default for its job. */
  preferred?: boolean;
  /** Avoid unless explicitly asked (superseded by a better model / user dislike).
   *  list_models surfaces this so agents route around it by default. */
  avoid?: boolean;
}

/** The catalog, keyed by model-kind (checkpoints, loras, vaes, …) then by the
 *  exact ComfyUI filename the loader reports. */
export type ModelCatalog = Record<string, Record<string, ModelCatalogEntry>>;

/** One installed model as surfaced by list_models: the live filename plus its
 *  catalog annotation (if any). `catalogued: false` = installed but not yet
 *  described — an agent/user may annotate it, and it can still be used freely. */
export interface ModelDescription extends ModelCatalogEntry {
  file: string;
  catalogued: boolean;
}

export type ModelDownloadStatus = 'downloading' | 'done' | 'error';

/** Progress record for one in-flight or finished model download. */
export interface ModelDownloadState {
  id: string;
  url: string;
  type: string;
  filename: string;
  dest: string;
  status: ModelDownloadStatus;
  bytesDownloaded: number;
  totalBytes?: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}
