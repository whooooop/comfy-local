# Comfy Station

A local generation station on top of **ComfyUI**, driven by a Claude Code agent layer.
You speak natural language ("сгенерируй закат над городом", "апскейльни эту картинку",
"сделай процесс под X"); the agent routes to an existing **process**, authors a new one,
or runs a one-off. Everything flows through a **queue + keeper** — nothing touches
ComfyUI directly.

The runtime core (keeper, queue, ComfyUI client, HTTP/WS) is ported and de-domained from
the proven `tinywins/packages/devserver`; the hand-written domain pipelines are replaced
by a single **declarative manifest executor**.

## Quick start

```bash
npm install
npm run dev          # tsx watch; claims :5180, then the keeper brings ComfyUI up on :8000
curl http://127.0.0.1:5180/api/health
```

Configuration lives in `station.config.json` (port, ComfyUI launch command, health,
limits). For the ComfyUI Electron build on Windows, keep `comfy.detached: true` — its
launcher hands off to a background process and exits immediately if spawned directly.
Set `comfy.mode: "external"` + `url` if you run ComfyUI yourself and only want the keeper
to monitor it.

## Concepts

- **process** — a declarative recipe: `processes/<id>/process.json` (+ `.yaml`). Fields:
  `id, title, description, tags, scope, output, params, stages, save`. The generic
  executor interprets it: resolve templates → patch the workflow graph by dotted path →
  submit to ComfyUI → pick the output → chain stages → save with a provenance sidecar.
- **workflow** — an **API-format** ComfyUI graph (`<name>.api.json`) plus a required
  `<name>.workflow.json` sidecar carrying `description`/`tags`/`inputs`/`models` so the
  agent can match NL → workflow.
- **scope** — `global` (lives in this repo's `processes/`, visible everywhere) or
  `local` (lives in a project's `.comfy/processes/`, run ad-hoc by path).

See `processes/txt2img-sdxl/` (single stage) and `processes/img2img-upscale/` (a 2-stage
`@generate → upscale` chain) for working examples.

## HTTP API (`http://127.0.0.1:5180`)

| Method + path | Purpose |
|---|---|
| `GET /api/health` | server + comfy status + queue counts |
| `POST /api/tasks/:processId` | run a **global** process by id; body = params |
| `POST /api/tasks` | universal: `{ processId \| processPath \| manifest, params }` |
| `POST /api/generate` | same selectors + `validateOnly` for a preflight dry-run |
| `GET /api/tasks` · `GET /api/tasks/:id` · `POST /api/tasks/:id/cancel` | task state / cancel |
| `GET /api/processes` · `GET /api/processes/:id` | list (global) / full manifest |
| `GET /api/workflows[?projectDir=<abs>]` | workflow sidecar metadata (global + local) |
| `GET /api/models` · `GET /api/object-info` | parsed model lists / raw `/object_info` |
| `GET /api/outputs` | generated artifacts + their `.meta.json` |
| `WS /ws` | `task-*` / `comfy-*` events + snapshot on connect |

## Manifest patch & templates

- Patch map keys are dotted paths into the API graph: `"6.inputs.text"`.
- Values are templates: `{{name}}`, `{{name | randomIfNull}}` (seed),
  `{{name | default:X}}`. Special tokens: `{{processId}}`, `{{timestamp}}`, `{{ext}}`.
- Stage chaining: a stage with `input: "@prev"` uploads the previous stage's output to
  ComfyUI and substitutes `"@input"` in the patch with the uploaded ref.
- Escape hatch: a `process.ts` in the process folder exporting `run(input, ctx)` is used
  instead of interpreting `stages`.

## Agent layer

All generation goes through a single agent — there are no `/generate`, `/author-process`
or `/comfy-restart` skills; their playbooks are folded into the operator agent.

- `CLAUDE.md` — operator rules (routing, scope question, match-by-description, never hit
  `:8000`, the shared queue + retries/timeouts/stats).
- `.claude/agents/comfy-operator.md` — the operator subagent and the only entry point for
  generation (routing + running + authoring + restart).
- `scripts/comfy-restart.sh` — last-resort idempotent ComfyUI restart.
- `.claude/settings.json.example` — rename to `settings.json` to allowlist localhost API
  calls and recipe edits.

## Layout

```
processes/<id>/   process.json + *.api.json + *.workflow.json   (global recipes)
workflows/        shared global workflows (optional)
outputs/          generated artifacts + .meta.json sidecars
.runtime/         queue.json, stats.json, comfy.pid, comfy.log, tmp/<taskId>/
src/              config, paths, logger, bus, comfy/, queue/, process/, http/
```
