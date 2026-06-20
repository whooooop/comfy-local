import Fastify, { type FastifyInstance } from 'fastify';
import websocketPlugin from '@fastify/websocket';
import type { ComfyKeeper } from '../comfy/keeper.js';
import type { ComfyClient } from '../comfy/client.js';
import type { Runner } from '../queue/runner.js';
import { registerHealthRoutes } from './routes-health.js';
import { registerTaskRoutes } from './routes-tasks.js';
import { registerProcessRoutes } from './routes-processes.js';
import { registerIntrospectRoutes } from './routes-introspect.js';
import { registerWsHub } from './ws.js';

export async function buildServer(deps: {
  keeper: ComfyKeeper;
  comfy: ComfyClient;
  runner: Runner;
  host: string;
  port: number;
}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    disableRequestLogging: true,
    // Allow large uploads (inline manifests / future video) — raise the 1MB default.
    bodyLimit: 2_000_000_000,
  });

  await app.register(websocketPlugin);

  registerHealthRoutes(app, deps.keeper);
  registerTaskRoutes(app, deps.runner);
  registerProcessRoutes(app);
  registerIntrospectRoutes(app, deps.comfy);
  registerWsHub(app, deps.keeper);

  return app;
}
