import Fastify, { type FastifyInstance } from 'fastify';
import websocketPlugin from '@fastify/websocket';
import type { ComfyKeeper } from '../comfy/keeper.js';
import type { ComfyClient } from '../comfy/client.js';
import type { Runner } from '../queue/runner.js';
import type { DownloadManager } from '../models/download.js';
import { registerAuth } from './auth.js';
import { registerHealthRoutes } from './routes-health.js';
import { registerTaskRoutes } from './routes-tasks.js';
import { registerProcessRoutes } from './routes-processes.js';
import { registerIntrospectRoutes } from './routes-introspect.js';
import { registerComfyRoutes } from './routes-comfy.js';
import { registerWsHub } from './ws.js';
import { registerDownloadRoutes } from './routes-downloads.js';
import { registerMcp } from '../mcp/http.js';
import { resolveBaseUrl } from './base-url.js';

export async function buildServer(deps: {
  keeper: ComfyKeeper;
  comfy: ComfyClient;
  runner: Runner;
  downloads: DownloadManager;
  host: string;
  port: number;
  token?: string;
}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    disableRequestLogging: true,
    // Allow large uploads (inline manifests / future video) — raise the 1MB default.
    bodyLimit: 2_000_000_000,
  });

  await app.register(websocketPlugin);

  // Auth gate runs before every route (loopback free, remote needs a token).
  registerAuth(app, deps.token);

  registerHealthRoutes(app, deps.keeper);
  registerTaskRoutes(app, deps.runner);
  registerProcessRoutes(app);
  registerIntrospectRoutes(app, deps.comfy);
  registerComfyRoutes(app, deps.keeper, deps.comfy);
  registerDownloadRoutes(app, deps.downloads);
  registerWsHub(app, deps.keeper);
  registerMcp(app, {
    runner: deps.runner,
    keeper: deps.keeper,
    comfy: deps.comfy,
    downloads: deps.downloads,
    baseUrl: resolveBaseUrl(deps.host, deps.port),
  });

  return app;
}
