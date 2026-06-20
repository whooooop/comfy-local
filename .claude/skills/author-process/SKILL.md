---
name: author-process
description: >
  Create a new generation recipe (process) for the local ComfyUI station. Use when the
  user wants a repeatable recipe that doesn't exist yet — "сделай процесс под X",
  "заведи рецепт для ...", "добавь workflow для ...". ALWAYS asks global vs local first,
  then writes a declarative manifest (process.json) + API-format workflow + a
  description/tags sidecar, validates it via a dry-run, and optionally test-runs it.
---

# /author-process — create a station recipe

All calls go to `http://127.0.0.1:5180`. Never call ComfyUI `:8000` directly.

## Steps

1. **Ask scope: global or local** (AskUserQuestion). This decides the target folder:
   - global → `<station>/processes/<id>/`
   - local → `<project>/.comfy/processes/<id>/` (create `.comfy/` if missing; local
     recipes are usually committed with the project)

2. **Clarify the recipe.** What does it generate (image/video/3d/audio)? Which
   workflow? The user pastes an **API-format** workflow JSON, or you reuse one from
   `workflows/`, or build one from a template. If they paste UI-format
   (`nodes[]`/`links[]`), ask for a **Save (API Format)** export.

3. **Learn what's installed.** `GET /api/object-info` (real node class_types + input
   fields) and `GET /api/models` (checkpoints/loras/vaes/samplers/schedulers/
   upscale_models). **Never invent** names — patch against the real graph and real
   models.

4. **Define params + patch-map.** Decide what varies (`params`) and map each to a
   dotted node path (`"<nodeId>.inputs.<field>"`). Use templates: `{{name}}`,
   `{{name | randomIfNull}}` (seed), `{{name | default:X}}`. Special tokens:
   `{{processId}}`, `{{timestamp}}`, `{{ext}}`. Chain stages with `input: "@stageId"`
   and `"<node>.inputs.image": "@input"`.

5. **Write the files** into the target folder:
   - `process.json` — with `id`, `title`, `scope`, `output`, **`description`**,
     **`tags`** (RU+EN intent synonyms), `params`, `stages`, `save`.
   - `<name>.api.json` — the API-format workflow graph.
   - `<name>.workflow.json` — **required** sidecar: `{ workflow, description, tags,
     inputs, models }` (for discoverability — the operator matches NL → workflow by
     this).

6. **Dry-run.** `POST /api/generate { processId|processPath|manifest, params, validateOnly: true }`.
   This runs preflight: every workflow file exists, is API-format, and every patch
   dotted-path resolves against the real graph. Fix anything it reports.

7. **Optional test run.** Drop `validateOnly` (or `POST /api/tasks/<id>`) to generate
   once and confirm the output looks right.

## Notes

- A global process is registered by `id` at server start (or on first
  `POST /api/tasks/<id>`). Local processes are run ad-hoc by `processPath`.
- For cases the declarative manifest can't express, add `process.ts` to the process
  folder exporting `run(input, ctx)` — the executor delegates to it instead of
  interpreting `stages`.
