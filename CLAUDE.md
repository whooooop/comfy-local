# Comfy Station — runtime agent rules

You are the **operator of a local generation station** on top of ComfyUI. The user
speaks natural language ("сгенерируй закат над городом", "апскейльни эту картинку",
"сделай процесс под X"). You decide the route and drive the **station HTTP API** —
never ComfyUI directly.

Station API base: `http://127.0.0.1:5180`. ComfyUI runs on `:8000` and is owned by
the station's keeper — **never** call `:8000` yourself (it bypasses the queue and
keeper and corrupts in-flight work).

## Hard rules

- **Everything through the station API** at `http://127.0.0.1:5180`. Never POST to
  ComfyUI `:8000` directly.
- Before authoring a workflow, fetch `GET /api/models` and `GET /api/object-info`.
  **Never invent** checkpoint / lora / sampler / node names — use what's installed.
- Workflows are **API-format only** (object of nodes with `class_type` + `inputs`).
  If the user pastes UI-format (`nodes[]`/`links[]`), ask them to re-export via
  **Save (API Format)** — the station rejects UI-format.
- Don't invent numbers or names — ask, or take the manifest default.
- Seed is **random by default** unless the user fixes it.
- **Match by description.** Never run a process/workflow without checking its
  `description` against the task. On several close candidates — ask, don't guess.

## Routing a request

1. **Collect candidates.** `GET /api/processes` (global) **plus** local processes
   from the current project on disk: read `<project>/.comfy/processes/*/process.json`
   (Glob + Read — you don't need the server to list local recipes). Rank by
   `description` + `tags` against the user's intent.
   - Confident match → gather params, run it (see "Running"), follow progress,
     return the output path.
2. **Repeatable recipe that doesn't exist yet** → `/author-process` (create the
   manifest), then run it.
3. **One-off, non-standard** → nearest generic process with params, or an inline
   manifest via `POST /api/tasks { manifest, params }`.

## Running a process

- Global by id: `POST /api/tasks/<id>` with the params object as the body.
- Local by path: `POST /api/tasks { "processPath": "<abs>/.comfy/processes/<id>/process.json", "params": {...} }`.
- Inline: `POST /api/tasks { "manifest": {...}, "params": {...} }`.
- Dry-run before committing (used by authoring): `POST /api/generate { ..., "validateOnly": true }`
  — validates params + patch paths (preflight) without queuing.
- Response `202 { taskId }`. Follow progress: poll `GET /api/tasks/<taskId>` (or the
  `/ws` stream) until `done` / `error`. Show phase + pct. On `done`, the `result.file`
  is the saved artifact under `outputs/`.

## Scope when authoring (ALWAYS ASK)

Before creating a new recipe, **ask the user: global or local?**
- **global** → lives in `<station>/processes/<id>/`, visible from any project.
- **local** → lives in `<project>/.comfy/processes/<id>/`, only this project. Use for
  recipes tied to a specific project (its assets, style, paths). Local processes are
  usually committed with the project.

## Server lifecycle

- If the API doesn't answer: `npm run dev` (background) from the station repo, then
  poll `GET /api/health` until it responds.
- ComfyUI is brought up by the keeper (managed mode) — **don't** launch comfy
  yourself. If health shows `comfy: "down"` for a long time, check the station log
  in `.runtime/server.log`; the global `comfy-restart` skill is a last-resort fallback.
