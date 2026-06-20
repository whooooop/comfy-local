import fs from 'node:fs';
import { spawn, exec, type ChildProcess } from 'node:child_process';
import type { StationConfig } from '../config.js';
import { bus } from '../bus.js';
import { logger, appendRaw } from '../logger.js';
import { comfyLogFile, comfyPidFile } from '../paths.js';

/** Map our config priority names to PowerShell ProcessPriorityClass values.
 *  ComfyUI Desktop spawns a python child doing the heavy lifting; we apply
 *  this to the WHOLE descendant tree so the GPU worker also drops out of the
 *  foreground scheduling class. */
const PRIORITY_TO_PS: Record<string, string> = {
  idle: 'Idle',
  belownormal: 'BelowNormal',
  normal: 'Normal',
  abovenormal: 'AboveNormal',
  high: 'High',
};

/** Force Windows to evict the process's working-set into the pagefile. The
 *  process keeps running; pages reload on access. Applied recursively to the
 *  whole descendant tree (electron + python). */
function trimWorkingSetTreeWindows(rootPid: number): void {
  if (process.platform !== 'win32') return;
  const script = `
$ErrorActionPreference='SilentlyContinue';
$sig = '[DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr hwProc);';
if (-not ('Win32.PsApi' -as [type])) {
  Add-Type -MemberDefinition $sig -Name PsApi -Namespace Win32 | Out-Null
}
function Trim-Tree($pidIn) {
  $p = Get-Process -Id $pidIn -ErrorAction SilentlyContinue;
  if ($p) { try { [Win32.PsApi]::EmptyWorkingSet($p.Handle) | Out-Null } catch {} }
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$pidIn" | ForEach-Object { Trim-Tree $_.ProcessId }
}
Trim-Tree ${rootPid};
`.replace(/\s+/g, ' ').trim();
  exec(
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${script.replace(/"/g, '\\"')}"`,
    { windowsHide: true },
    (err) => {
      if (err) logger.debug({ err: err.message }, 'working-set trim failed (non-fatal)');
      else logger.info({ rootPid }, 'comfy working-set trimmed');
    },
  );
}

function applyPriorityTreeWindows(rootPid: number, priority: string): void {
  if (process.platform !== 'win32') return;
  const psClass = PRIORITY_TO_PS[priority];
  if (!psClass) return;
  const script = `
$ErrorActionPreference='SilentlyContinue';
function Set-Tree($pidIn,$cls) {
  $p = Get-Process -Id $pidIn -ErrorAction SilentlyContinue;
  if ($p) { try { $p.PriorityClass = $cls } catch {} }
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$pidIn" | ForEach-Object { Set-Tree $_.ProcessId $cls }
}
Set-Tree ${rootPid} '${psClass}';
`.replace(/\s+/g, ' ').trim();
  exec(
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${script.replace(/"/g, '\\"')}"`,
    { windowsHide: true },
    (err) => {
      if (err) logger.debug({ err: err.message }, 'priority apply failed (non-fatal)');
    },
  );
}

export interface ComfyKeeper {
  /** Current ComfyUI base URL, ready for ComfyClient.getBaseUrl(). */
  url(): string;
  /** True after a successful health-check; false during downtime/restart. */
  isUp(): boolean;
  /** Force immediate ping; updates `up` and emits comfy-up/comfy-down on
   *  transition. Used by /ws snapshot so a new client doesn't get a stale
   *  cached up=true (health-loop detects a crash via failLimit*intervalMs). */
  forceCheck(timeoutMs?: number): Promise<boolean>;
  /** Wait until ComfyUI is up (or rejects on timeout). */
  waitUntilUp(timeoutMs?: number): Promise<void>;
  /** If the process was idle-shut-down — bring it up and wait. Otherwise just
   *  wait. Used by the runner before starting a task. */
  ensureUp(timeoutMs?: number): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Killed to save resources while idle — but unlike stop() allows ensureUp()
   *  to bring the process back when a task arrives. */
  idleShutdown(): Promise<void>;
  /** Force the OS to evict ComfyUI's working-set into the pagefile. Called by
   *  the runner when the queue goes idle. No-op if not managed / not Windows. */
  trimMemory(): void;
  /** Mode + restart counters for /api/health. */
  status(): { mode: 'managed' | 'external'; restarts: number; lastSeenAt?: string; up: boolean };
}

const PORT_REGEXES = [
  /(?:To see the GUI go to:\s*)https?:\/\/[^:\s]+:(\d+)/i,
  /(?:listening|starting server).*?:(\d+)/i,
];

/** Restart-rate guard: more than N crashes in WINDOW ms → long backoff. */
const MAX_RESTARTS_PER_WINDOW = 5;
const RESTART_WINDOW_MS = 5 * 60_000;

/** A clean (code 0) exit faster than this after spawn is a single-instance
 *  bounce / launcher hand-off, not a crash. See child.on('exit'). */
const FAST_EXIT_MS = 4_000;

export function createKeeper(config: StationConfig): ComfyKeeper {
  const mode = config.comfy.mode;
  let currentUrl: string =
    mode === 'external'
      ? (config.comfy as { url: string }).url
      : `http://127.0.0.1:${(config.comfy as { port?: number }).port ?? 8000}`;

  let child: ChildProcess | null = null;
  let detachedMode = false;
  let healthTimer: NodeJS.Timeout | null = null;
  let priorityTimer: NodeJS.Timeout | null = null;
  let failCount = 0;
  let up = false;
  let stopping = false;
  let idleStopped = false;
  let respawning = false;
  let startupGraceUntil = 0;
  let restartTimes: number[] = [];
  let lastSeenAt: string | undefined;
  let restarts = 0;
  let portKnown: boolean =
    mode === 'external' || (mode === 'managed' && !!(config.comfy as { port?: number }).port);

  async function pingOnce(timeoutMs = 10_000): Promise<boolean> {
    // /queue — cheapest endpoint, responds instantly even while the GPU is busy
    // in a heavy CUDA call. /system_stats internally calls
    // torch.cuda.mem_get_info(), which can block for tens of seconds under load
    // → false SIGKILL of a live Comfy. /queue only reads the in-memory
    // PromptQueue, no CUDA / hardware probes.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${currentUrl}/queue`, { signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  function startHealthLoop(): void {
    if (healthTimer) return;
    healthTimer = setInterval(async () => {
      if (stopping) return;
      const ok = await pingOnce();
      if (ok) {
        if (!up) {
          up = true;
          lastSeenAt = new Date().toISOString();
          bus.emit({ type: 'comfy-up', payload: { url: currentUrl } });
          logger.info({ url: currentUrl }, 'comfy-up');
        }
        lastSeenAt = new Date().toISOString();
        failCount = 0;
        startupGraceUntil = 0;
        return;
      }
      // Startup grace: ComfyUI loads models for tens of seconds, /queue may not
      // answer yet. Without grace we'd hit failLimit and kill a just-spawned
      // child → infinite "spawn → SIGKILL → spawn".
      if (Date.now() < startupGraceUntil) return;
      failCount++;
      if (failCount < config.health.failLimit) return;
      if (up) {
        up = false;
        bus.emit({
          type: 'comfy-down',
          payload: { reason: `failed ${failCount} healthchecks`, mode },
        });
        if (mode === 'external') {
          logger.warn(
            { failCount, url: currentUrl },
            'comfy-down — external mode: cannot restart, bring it up manually or switch comfy.mode to "managed"',
          );
        } else {
          logger.warn({ failCount, url: currentUrl }, 'comfy-down — restarting');
        }
      }
      if (mode === 'managed' && !stopping && !idleStopped) {
        await respawn();
      }
    }, config.health.intervalMs);
  }

  function stopHealthLoop(): void {
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
  }

  async function killChild(): Promise<void> {
    if (!child || child.killed) return;
    const pid = child.pid;
    return new Promise((resolve) => {
      const onExit = (): void => resolve();
      child!.once('exit', onExit);
      try {
        // SIGKILL is the only signal Windows handles reliably for spawned exes.
        child!.kill('SIGKILL');
      } catch (err) {
        logger.warn({ err: (err as Error).message, pid }, 'failed to kill comfy');
        resolve();
      }
      // Safety net — don't hang forever if exit never fires.
      setTimeout(resolve, 5_000);
    });
  }

  /** Kill every ComfyUI.exe (Electron is multi-process; any of them may hold
   *  the single-instance lock) and the owner of the comfy port (the venv python
   *  — otherwise a fresh instance can't bind the port). Best-effort, Windows
   *  only. Called from respawn() when nobody answers the port: without it a
   *  fresh spawn keeps bouncing off a dead instance's lock (exit 0 in ~60ms)
   *  and killChild() can't reach the orphaned process. */
  function killAllComfyProcesses(): Promise<void> {
    if (process.platform !== 'win32') return Promise.resolve();
    const port = Number(new URL(currentUrl).port) || 8000;
    const script = `
$ErrorActionPreference='SilentlyContinue';
Get-Process -Name ComfyUI -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue;
$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue;
if ($c) { $c.OwningProcess | Select-Object -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }
`.replace(/\s+/g, ' ').trim();
    return new Promise((resolve) => {
      exec(
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "${script.replace(/"/g, '\\"')}"`,
        { windowsHide: true },
        (err) => {
          if (err) logger.debug({ err: err.message }, 'killAllComfyProcesses failed (non-fatal)');
          else logger.info({ port }, 'cleared stale ComfyUI.exe + port owner before respawn');
          resolve();
        },
      );
    });
  }

  async function respawn(): Promise<void> {
    // Re-entrancy guard: health-loop, child.exit and forceCheck can call
    // respawn() concurrently. Without this we get 2-3 simultaneous spawns that
    // the single-instance lock kills instantly → restart counter overflows.
    if (respawning) return;
    respawning = true;
    try {
      const now = Date.now();
      restartTimes = restartTimes.filter((t) => now - t < RESTART_WINDOW_MS);
      const backoffMs = (config.comfy as { restartBackoffMs?: number }).restartBackoffMs ?? 5_000;
      if (restartTimes.length >= MAX_RESTARTS_PER_WINDOW) {
        const oldest = restartTimes[0];
        const waitMs = Math.max(backoffMs, RESTART_WINDOW_MS - (now - oldest));
        logger.error(
          { count: restartTimes.length, waitMs },
          'comfy max restarts reached — long backoff before next attempt',
        );
        await new Promise((r) => setTimeout(r, waitMs));
        restartTimes = [];
      }
      restartTimes.push(Date.now());
      restarts++;
      bus.emit({ type: 'comfy-restarting', payload: { attempt: restarts } });
      await killChild();

      // Maybe ComfyUI is already running (launched manually). Adopt it instead
      // of opening a second window — health-loop will see up=true next tick.
      if (await pingOnce(2_000)) {
        logger.info({ url: currentUrl }, 'comfy already up — adopting external process, skipping spawn');
        return;
      }

      // Nobody answers the port, but a dead ComfyUI.exe may still hold the
      // Electron single-instance lock — any spawn bounces off it forever. Kill
      // all ComfyUI.exe and the port owner so a fresh spawn can take the lock.
      await killAllComfyProcesses();

      await new Promise((r) => setTimeout(r, backoffMs));
      if (stopping) return;
      await spawnManaged();
    } finally {
      respawning = false;
    }
  }

  function adoptPidIfPossible(): boolean {
    if (mode !== 'managed') return false;
    if (!fs.existsSync(comfyPidFile)) return false;
    const raw = fs.readFileSync(comfyPidFile, 'utf8').trim();
    const pid = Number(raw);
    if (!Number.isFinite(pid) || pid <= 0) {
      try { fs.unlinkSync(comfyPidFile); } catch { /* ignore */ }
      return false;
    }
    try {
      // Signal 0 = existence check.
      process.kill(pid, 0);
      logger.info({ pid }, 'adopting existing comfy process from pid file');
      return true;
    } catch {
      try { fs.unlinkSync(comfyPidFile); } catch { /* ignore */ }
      return false;
    }
  }

  async function spawnManaged(): Promise<void> {
    if (mode !== 'managed') return;
    const cfg = config.comfy as Extract<StationConfig['comfy'], { mode: 'managed' }>;
    logger.info({ command: cfg.command, args: cfg.args, cwd: cfg.cwd }, 'spawning comfy');
    failCount = 0;
    startupGraceUntil = Date.now() + cfg.startupTimeoutMs;

    // Detached launch for the ComfyUI Electron build: its launcher hands off to
    // a background process and exits instantly when spawned as a direct child
    // (single-instance bounce → nothing actually starts). `cmd /c start "" /b`
    // detaches the real ComfyUI; we then track it by port, not by child handle.
    if (process.platform === 'win32' && cfg.detached) {
      detachedMode = true;
      const launcher = spawn('cmd', ['/c', 'start', '', cfg.command, ...cfg.args], {
        cwd: cfg.cwd,
        stdio: 'ignore',
        windowsHide: true,
        env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
      });
      launcher.unref();
      // portKnown is already true (configured port); health-loop adopts comfy
      // once it binds the port. No stdout to read, no child to track.
      return;
    }

    child = spawn(cfg.command, cfg.args, {
      cwd: cfg.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
    });
    if (child.pid) {
      try { fs.writeFileSync(comfyPidFile, String(child.pid)); } catch { /* ignore */ }
    }

    // Lower the priority of the process and all descendants (electron + python).
    // Python workers appear with a delay and may restart, so re-apply every 30s
    // while the process lives.
    if (cfg.priority && child.pid) {
      const rootPid = child.pid;
      const apply = (): void => applyPriorityTreeWindows(rootPid, cfg.priority!);
      setTimeout(apply, 1_500);
      setTimeout(apply, 8_000);
      if (priorityTimer) clearInterval(priorityTimer);
      priorityTimer = setInterval(apply, 30_000);
    }

    const startedAt = Date.now();
    const onLine = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      appendRaw(comfyLogFile, text);
      if (portKnown) return;
      for (const re of PORT_REGEXES) {
        const m = text.match(re);
        if (m) {
          const port = Number(m[1]);
          if (Number.isFinite(port)) {
            currentUrl = `http://127.0.0.1:${port}`;
            portKnown = true;
            logger.info({ port, url: currentUrl }, 'comfy port detected');
          }
          break;
        }
      }
    };
    child.stdout?.on('data', onLine);
    child.stderr?.on('data', onLine);

    child.on('exit', (code, signal) => {
      const aliveMs = Date.now() - startedAt;
      logger.warn({ code, signal, aliveMs }, 'comfy exited');
      if (priorityTimer) { clearInterval(priorityTimer); priorityTimer = null; }
      if (up) {
        up = false;
        bus.emit({ type: 'comfy-down', payload: { reason: `process exited code=${code}`, mode } });
      }
      child = null;
      try { fs.unlinkSync(comfyPidFile); } catch { /* ignore */ }
      if (stopping || idleStopped) return;
      // ComfyUI Electron is single-instance. A spawn that bounces off an already
      // held lock (dead/foreign ComfyUI.exe) exits cleanly code 0 in ~100ms.
      // Respawning from here → infinite bounce-loop. A fast clean exit is not a
      // crash to fix with an instant respawn: hand recovery to the health-loop.
      // It waits out the startup grace and only then calls respawn(), which now
      // first kills dead ComfyUI.exe — breaking the lock deadlock.
      if (code === 0 && aliveMs < FAST_EXIT_MS) {
        logger.warn(
          { aliveMs },
          'comfy exited fast & clean (single-instance bounce / launcher hand-off) — health-loop will recover',
        );
        return;
      }
      // A real crash — respawn immediately.
      void respawn();
    });

    // Wait for port discovery (or rely on configured port) before health-loop.
    if (!portKnown) {
      const deadline = startedAt + cfg.startupTimeoutMs;
      while (!portKnown && Date.now() < deadline && !stopping) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!portKnown) {
        logger.error('comfy startup timed out — no port detected in stdout');
      }
    }
  }

  async function start(): Promise<void> {
    if (mode === 'managed') {
      // 1. Adopt by our own pid file (from a previous server life).
      if (adoptPidIfPossible()) {
        startHealthLoop();
        return;
      }
      // 2. Adopt an externally-launched instance (user opened ComfyUI Desktop).
      // Don't spawn — a second window would be killed by the single-instance
      // lock → respawn loop.
      if (await pingOnce(2_000)) {
        logger.info({ url: currentUrl }, 'comfy already up — adopting external process');
      } else {
        await spawnManaged();
      }
    }
    startHealthLoop();
  }

  async function stop(): Promise<void> {
    stopping = true;
    stopHealthLoop();
    if (priorityTimer) { clearInterval(priorityTimer); priorityTimer = null; }
    if (mode === 'managed') {
      await killChild();
      try { fs.unlinkSync(comfyPidFile); } catch { /* ignore */ }
    }
  }

  async function idleShutdown(): Promise<void> {
    if (mode !== 'managed') return;
    if (stopping || idleStopped) return;
    // Detached mode has no child handle — gate on `up` instead of `child`.
    if (!detachedMode && !child) return;
    if (detachedMode && !up) return;
    idleStopped = true;
    stopHealthLoop();
    if (priorityTimer) { clearInterval(priorityTimer); priorityTimer = null; }
    logger.info('comfy idle-shutdown — no active tasks');
    if (up) {
      up = false;
      bus.emit({ type: 'comfy-down', payload: { reason: 'idle-shutdown', mode } });
    }
    if (detachedMode) await killAllComfyProcesses();
    else await killChild();
    try { fs.unlinkSync(comfyPidFile); } catch { /* ignore */ }
  }

  async function ensureUp(timeoutMs = 90_000): Promise<void> {
    if (up) return;
    if (mode === 'managed' && idleStopped) {
      idleStopped = false;
      logger.info('comfy waking up from idle-shutdown');
      // A foreign instance may have been launched manually while we were idle —
      // adopt instead of spawning again.
      if (await pingOnce(2_000)) {
        logger.info({ url: currentUrl }, 'comfy already up after wake — adopting');
      } else {
        await spawnManaged();
      }
      startHealthLoop();
    }
    await waitUntilUp(timeoutMs);
  }

  async function forceCheck(timeoutMs = 1_500): Promise<boolean> {
    const ok = await pingOnce(timeoutMs);
    if (ok) {
      if (mode === 'managed' && idleStopped) {
        // Someone brought ComfyUI up manually while we were idle-stopped —
        // adopt and restore the keeper to normal, else the health-loop stays
        // off and we won't notice a crash.
        idleStopped = false;
        startHealthLoop();
        logger.info({ url: currentUrl }, 'comfy adopted while idle-stopped — health loop restarted');
      }
      if (!up) {
        up = true;
        lastSeenAt = new Date().toISOString();
        bus.emit({ type: 'comfy-up', payload: { url: currentUrl } });
        logger.info({ url: currentUrl }, 'comfy-up (force-check)');
      }
      lastSeenAt = new Date().toISOString();
      failCount = 0;
    } else if (up) {
      up = false;
      failCount = config.health.failLimit;
      bus.emit({
        type: 'comfy-down',
        payload: { reason: 'force-check failed', mode },
      });
      logger.warn({ url: currentUrl }, 'comfy-down (force-check)');
    }
    return ok;
  }

  async function waitUntilUp(timeoutMs = 60_000): Promise<void> {
    if (up) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (up) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('ComfyUI not up within timeout');
  }

  function trimMemory(): void {
    if (mode !== 'managed') return;
    const cfg = config.comfy as Extract<StationConfig['comfy'], { mode: 'managed' }>;
    if (!cfg.idleTrimMemory) return;
    const pid = child?.pid;
    if (!pid) return;
    trimWorkingSetTreeWindows(pid);
  }

  return {
    url: () => currentUrl,
    isUp: () => up,
    forceCheck,
    waitUntilUp,
    ensureUp,
    start,
    stop,
    idleShutdown,
    trimMemory,
    status: () => ({ mode, restarts, lastSeenAt, up }),
  };
}
