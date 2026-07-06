# Comfy Station — agent rules

The station is a **native single-process daemon** that fronts a local ComfyUI. It
exposes an **MCP server** (`comfy-station`) — that is the way agents drive
generation. It also keeps a REST API on the same port for scripts/debugging. The
daemon owns the queue, the ComfyUI lifecycle (keeper), run statistics, the model
catalog, and model downloads.

There is **no `comfy-operator` agent** anymore. Generation is split in two:

- **Running** (submit, follow, queue, models, downloads) → the `comfy-station`
  **MCP tools**. Any agent can call them.
- **Authoring** a new recipe (designing a workflow/process) → the **`comfy-author`
  skill** (global: `~/.claude/skills/comfy-author/`, so it's available from any
  project). Load it on demand when nothing fits.

## Talking to the station (MCP)

Connect once, then use the tools:

```
claude mcp add --transport http comfy-station http://127.0.0.1:5180/mcp
# remote machine: add  --header "Authorization: Bearer <token>"  and use the station's LAN IP
```

Tools: `health`, `queue_status`, `list_processes`, `get_process`, `list_models`,
`object_info`, `submit_task`, `get_task`, `cancel_task`, `clear_queue`,
`download_model`, `get_download`.

Base URL `http://127.0.0.1:5180`. ComfyUI runs on `:8000` and is owned by the
keeper — **never** call `:8000` yourself (it bypasses the queue+keeper and the
station silently drops foreign work).

## How generation flows

1. **Match first.** `list_processes` (+ local `<project>/.comfy/processes/*/process.json`)
   and rank by `description`/`tags`. Confident match → run it.
2. **Run.** `submit_task { processId | processPath | manifest, params, label }`.
   Always pass a human `label`. Then `get_task { taskId, waitMs }` until
   `done`/`error`. On `done`, `result.file` is the artifact under `outputs/`.
   The server handles ordering, single-flight (one prompt in ComfyUI at a time),
   ETAs, watchdog timeouts, retries (re-queue to end, up to 3; `taskId` stable),
   and records real durations.
3. **Nothing fits + repeatable** → load the `comfy-author` skill, author a process,
   then run it. **One-off** → pass an inline `manifest` to `submit_task`.
4. **"Что в очереди?"** → `queue_status` (active/queued/recent + ETAs).

## Models: guide, don't restrict

`list_models` returns installed models merged with a curated catalog
(`models.catalog.json`): `base`, `purpose`, `tags`, `when`. Files not yet
described come back `catalogued: false` — still usable; annotate them as you learn
what they are. Installed models are **not a limit**: `download_model { url, type }`
pulls new ones from HuggingFace/Civitai into `models/<type>/` (poll `get_download`),
then they appear in `list_models`. Never invent checkpoint/lora/sampler/node
names — read `list_models` + `object_info` first. Seed random unless the user fixes it.

## The daemon (what it is, how it runs)

- **Headless ComfyUI, no Electron.** Managed mode launches
  `<.venv>\python.exe main.py --port 8000 --base-directory D:\comfy` as a tracked
  child. The keeper starts it on demand, **trims its working set** into the
  pagefile when idle (`idleTrimDelayMs`), and **fully shuts it down** when the
  queue stays empty (`idleShutdownDelayMs`) — respawning on the next task. This is
  the main lever for low resource use; the daemon itself is a light Fastify server.
- **State files under `.runtime/`** (this repo): `queue.json` (the single shared
  queue — every agent goes through one server + one runner) and `stats.json`
  (learned durations per `<kind>__<size>__<model>` bucket, for ETAs/timeouts). You
  do **not** read/write these yourself — go through the MCP tools.
- **Remote access + auth.** Loopback clients are trusted with no token. For LAN,
  set `host` (e.g. `0.0.0.0`) and `auth.token` in `station.config.json` (or
  `STATION_HOST` / `STATION_TOKEN` env) — non-loopback requests then require
  `Authorization: Bearer <token>`; without a token they are refused.

## Build & lifecycle

- **Dev:** `npm run dev` (tsx watch) or `npm start`. Poll `GET /api/health`.
- **Native exe:** `npm run build` → `comfy-station.exe` (bun compile). It finds its
  data root from `STATION_REPO_ROOT`, else a package.json above it, else the folder
  the exe sits in — so keep the exe next to `processes/` + `station.config.json`.
- **Autostart:** `powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1`
  (`-BindHost 0.0.0.0 -Token <secret>` for LAN; `-Uninstall` to remove). Registers
  a per-user logon task that restarts on failure.
- If ComfyUI won't come up, check `.runtime/comfy.log` and `.runtime/server.log`.
  The keeper normally recovers it; don't launch ComfyUI by hand.

## Hard rules

- **Everything through the station** (MCP or REST on :5180). Never POST to ComfyUI
  `:8000` — the station drops any prompt it didn't submit.
- **One task at a time.** Submit, follow to `done`/`error`, then the next. To wipe a
  runaway queue: `clear_queue`.
- **API-format workflows only.** UI-format (`nodes[]`/`links[]`) → ask for a
  **Save (API Format)** re-export.
- **Match by description** before running or authoring — don't run the wrong recipe
  or author a near-duplicate. Several close candidates → ask.
