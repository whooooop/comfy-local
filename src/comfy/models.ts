/** Pull an enum list out of /object_info: objectInfo[class].input.required[field][0]. */
export function extractEnum(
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

/** The model families the station surfaces, keyed by ComfyUI folder type. Each
 *  maps to the loader node + field that enumerates installed files. `file: true`
 *  kinds are on-disk model files (annotated by the catalog); the others are
 *  algorithmic choices (samplers/schedulers) that ComfyUI just offers. */
export const MODEL_KINDS: { key: string; className: string; field: string; file: boolean }[] = [
  { key: 'checkpoints', className: 'CheckpointLoaderSimple', field: 'ckpt_name', file: true },
  { key: 'diffusion_models', className: 'UNETLoader', field: 'unet_name', file: true },
  { key: 'loras', className: 'LoraLoader', field: 'lora_name', file: true },
  { key: 'vaes', className: 'VAELoader', field: 'vae_name', file: true },
  { key: 'upscale_models', className: 'UpscaleModelLoader', field: 'model_name', file: true },
  { key: 'samplers', className: 'KSampler', field: 'sampler_name', file: false },
  { key: 'schedulers', className: 'KSampler', field: 'scheduler', file: false },
];

/** Parsed lists of installed models from a raw /object_info payload. */
export function installedModels(objectInfo: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const { key, className, field } of MODEL_KINDS) {
    out[key] = extractEnum(objectInfo, className, field);
  }
  return out;
}
