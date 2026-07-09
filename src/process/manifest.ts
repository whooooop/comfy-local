import { z } from 'zod';

/** ---- Manifest schema (validates process.json / process.yaml) ---------- */

export const ParamSpecSchema = z.object({
  type: z.enum(['string', 'integer', 'number', 'boolean']),
  required: z.boolean().optional(),
  /** Default value. `null` is allowed and meaningful (e.g. seed: null = random). */
  default: z.unknown().optional(),
  describe: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  /** Hint for the agent: enum values live under this /object_info path,
   *  e.g. "models.checkpoints". Not enforced at runtime. */
  enumFrom: z.string().optional(),
});
export type ParamSpec = z.infer<typeof ParamSpecSchema>;

export const StageSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('comfy-workflow'),
  /** Either a workflow filename relative to the process dir (e.g.
   *  "workflow.api.json"), or an API-format graph inlined as an object — the
   *  latter is what `run_workflow` submits, having no process dir on disk. */
  workflow: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
  /** Optional ref to a previous stage's output buffer: "@stageId". Uploaded to
   *  ComfyUI; "@input" in `patch` is replaced with the uploaded ref. */
  input: z.string().optional(),
  /** Dotted-path → template/value, e.g. { "6.inputs.text": "{{prompt}}" }. */
  patch: z.record(z.string(), z.unknown()).default({}),
  /** Output picker: first-image | by-node:<id> | first-video | first-gltf | first-audio. */
  pick: z.string().default('first-image'),
  timeoutMs: z.number().int().positive().optional(),
});
export type Stage = z.infer<typeof StageSchema>;

export const SaveSchema = z.object({
  /** Which stage's output to save: "@stageId". Default = last stage. */
  from: z.string().optional(),
  /** Output dir template, e.g. "outputs/{{processId}}". */
  dir: z.string().default('outputs/{{processId}}'),
  /** Filename template, e.g. "{{processId}}_{{timestamp}}.{{ext}}". */
  name: z.string().default('{{processId}}_{{timestamp}}.{{ext}}'),
});
export type Save = z.infer<typeof SaveSchema>;

export const ProcessManifestSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9-_]*$/i, 'id must be a slug'),
  title: z.string().min(1),
  description: z.string().min(1),
  tags: z.array(z.string()).default([]),
  scope: z.enum(['global', 'local']).default('global'),
  output: z.enum(['image', 'video', 'model3d', 'audio', 'text']).default('image'),
  requiresComfy: z.boolean().optional(),
  params: z.record(z.string(), ParamSpecSchema).default({}),
  stages: z.array(StageSchema).min(1),
  save: SaveSchema.default({ dir: 'outputs/{{processId}}', name: '{{processId}}_{{timestamp}}.{{ext}}' }),
});
export type ProcessManifest = z.infer<typeof ProcessManifestSchema>;

/** Public listing shape for GET /api/processes. */
export interface ProcessSummary {
  id: string;
  title: string;
  description: string;
  tags: string[];
  output: ProcessManifest['output'];
  scope: ProcessManifest['scope'];
}

export function summarize(m: ProcessManifest): ProcessSummary {
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    tags: m.tags,
    output: m.output,
    scope: m.scope,
  };
}

/** ---- Build a runtime zod validator from a manifest's `params` ---------- */

export function buildZodFromParams(params: Record<string, ParamSpec>): z.ZodTypeAny {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [name, spec] of Object.entries(params)) {
    let base: z.ZodTypeAny;
    switch (spec.type) {
      case 'string':
        base = z.string();
        break;
      case 'integer':
        base = z.number().int();
        if (typeof spec.min === 'number') base = (base as z.ZodNumber).min(spec.min);
        if (typeof spec.max === 'number') base = (base as z.ZodNumber).max(spec.max);
        break;
      case 'number':
        base = z.number();
        if (typeof spec.min === 'number') base = (base as z.ZodNumber).min(spec.min);
        if (typeof spec.max === 'number') base = (base as z.ZodNumber).max(spec.max);
        break;
      case 'boolean':
        base = z.boolean();
        break;
    }

    // A param with an explicit `default` (including null) is optional and the
    // default is applied. A `required` param must be provided. Otherwise the
    // field is optional.
    if (Object.prototype.hasOwnProperty.call(spec, 'default')) {
      const def = spec.default;
      // `null` defaults (e.g. seed) must survive validation — allow null and
      // default to it; the executor turns null into a random seed via filters.
      base = base.nullable().default(def as never);
    } else if (spec.required) {
      // leave as-is (required)
    } else {
      base = base.optional();
    }
    shape[name] = base;
  }
  // Allow extra keys through (agent may pass harmless extras); we only read declared params.
  return z.object(shape).passthrough();
}
