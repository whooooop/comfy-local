---
name: generate
description: >
  Fast path to generate something on the local ComfyUI station from a natural-language
  request. Use when the user says "сгенерируй X", "нарисуй", "сделай картинку",
  "generate", "апскейльни", and a suitable process likely already exists. Matches the
  request to a process, fills params, runs it through the station API, follows progress,
  and returns the output file. If nothing matches, suggests /author-process.
---

# /generate — run a generation on the station

All calls go to `http://127.0.0.1:5180`. Never call ComfyUI `:8000` directly.

## Steps

1. **Ensure the server is up.** `GET /api/health`. If it doesn't answer, run
   `npm run dev` in the station repo (background) and poll `/api/health` until it
   responds. If `comfy: "down"` persists, check `.runtime/server.log` (keeper brings
   ComfyUI up itself — don't launch it manually).

2. **Match the request to a process.**
   - Global candidates: `GET /api/processes` → `[{id, title, description, tags, output, scope}]`.
   - Local candidates: if working inside a project, also read
     `<project>/.comfy/processes/*/process.json` from disk (Glob + Read).
   - Rank by `description` + `tags` vs the user's intent. Verify the chosen process's
     `description` actually fits the task.
   - Several close matches → ask the user (AskUserQuestion). None → propose
     `/author-process`.

3. **Fill params.** Read the chosen `process.json` `params`. Pull values from the
   user's message; ask for any missing **required** ones; use defaults for the rest.
   Leave seed unset (random) unless the user fixed it.

4. **Run it.**
   - Global: `POST /api/tasks/<id>` with the params object as body.
   - Local: `POST /api/tasks { processPath: "<abs>/process.json", params: {...} }`.
   - Expect `202 { taskId }`. On `409` the same job is already running.
   - On `400` with a preflight message, the workflow/patch is broken — fix it or fall
     back to /author-process.

5. **Follow progress.** Poll `GET /api/tasks/<taskId>` (or subscribe to `/ws`) until
   `status` is `done` or `error`. Show `progress.phase` + `progress.pct`.

6. **Return the result.** On `done`, `result.file` is the saved artifact under
   `outputs/` (a `.meta.json` sidecar records provenance). Report the path; open it if
   the user wants.
