import net from 'node:net';
import { logger } from './logger.js';
import { loadConfig, resolveModelsDir } from './config.js';
import { ensureRuntimeDirs, repoRoot } from './paths.js';
import { ComfyClient } from './comfy/client.js';
import { createKeeper } from './comfy/keeper.js';
import { DownloadManager } from './models/download.js';
import { queue } from './queue/store.js';
import { stats } from './queue/stats.js';
import { Runner } from './queue/runner.js';
import { TERMINAL_STATUSES, type TaskOrigin } from './queue/types.js';
import { discoverGlobalProcesses, rehydrateTargets } from './process/registry.js';
import { buildServer } from './http/server.js';
import { launchTray } from './tray.js';

/** Probe: is a TCP port free? true = free, false = taken. */
function probePortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

/** Wait for the port to free up. On hot-reload (tsx watch) the previous server
 *  lingers in graceful shutdown for a couple of seconds — a legitimate hand-off.
 *  If still busy past `timeoutMs`, another persistent server owns it. */
async function waitForPort(host: string, port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let logged = false;
  for (;;) {
    if (await probePortFree(host, port)) return true;
    if (Date.now() >= deadline) return false;
    if (!logged) {
      logger.info({ port }, 'port busy — waiting for previous server to release it');
      logged = true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function bootstrap(): Promise<void> {
  ensureRuntimeDirs();
  const config = loadConfig();
  logger.info({ port: config.port, comfyMode: config.comfy.mode, repoRoot }, 'comfy-station starting');

  const keeper = createKeeper(config);
  const comfy = new ComfyClient({ getBaseUrl: () => keeper.url() });

  const registered = await discoverGlobalProcesses();
  logger.info({ registered }, 'global processes discovered');

  const idleTrimDelayMs =
    config.comfy.mode === 'managed' ? config.comfy.idleTrimDelayMs : undefined;
  const idleShutdownDelayMs =
    config.comfy.mode === 'managed' ? config.comfy.idleShutdownDelayMs : undefined;
  const runner = new Runner({ comfy, keeper, idleTrimDelayMs, idleShutdownDelayMs });

  const modelsDir = resolveModelsDir(config);
  const downloads = new DownloadManager(modelsDir, comfy);
  logger.info({ modelsDir: modelsDir ?? '(unknown — downloads disabled)' }, 'download manager ready');

  const loopbackHost = /^(127\.|::1$|localhost$)/.test(config.host);
  if (!loopbackHost && !config.auth.token) {
    logger.warn(
      { host: config.host },
      'station bound to a non-loopback host WITHOUT an auth token — remote requests will be refused (503). Set auth.token (or STATION_TOKEN) to allow LAN access.',
    );
  }
  const app = await buildServer({
    keeper,
    comfy,
    runner,
    downloads,
    host: config.host,
    port: config.port,
    token: config.auth.token,
  });

  // Take the port BEFORE keeper.start(). A second server (hot-reload hand-off,
  // accidental double launch) must not spawn its own ComfyUI — that orphan
  // would hit ComfyUI's single-instance lock and crash-loop, dragging the real
  // instance down. So claim the port exclusively first, only then touch ComfyUI.
  const portFree = await waitForPort(config.host, config.port);
  if (!portFree) {
    logger.warn(
      { port: config.port },
      'comfy-station already running on this port — exiting (no ComfyUI spawned)',
    );
    process.exit(0);
  }
  await app.listen({ host: config.host, port: config.port });
  logger.info({ host: config.host, port: config.port }, 'comfy-station listening');

  // Port is ours — now it's safe to bring up the persistent queue and ComfyUI.
  queue.load();
  // Restore pipelines for tasks that were NOT started from a global recipe,
  // before bootstrapReset requeues them — otherwise they die on "unknown
  // pipeline kind" the moment the runner picks them up.
  const origins = queue
    .list()
    .filter((t) => !TERMINAL_STATUSES.has(t.status))
    .map((t) => t.origin)
    .filter((o): o is TaskOrigin => o !== undefined);
  const restored = await rehydrateTargets(origins);
  if (restored) logger.info({ restored }, 'restored pipelines for in-flight tasks');
  queue.bootstrapReset();
  stats.load();
  await keeper.start();
  void runner.loop();

  // Windowless exe → give it a tray presence (icon + status + controls).
  launchTray();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down');
    try { await app.close(); } catch { /* ignore */ }
    try { await keeper.stop(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error({ err: (err as Error).message, stack: (err as Error).stack }, 'bootstrap failed');
  process.exit(1);
});
