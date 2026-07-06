import type { FastifyInstance } from 'fastify';
import type { ComfyKeeper } from '../comfy/keeper.js';
import type { ComfyClient } from '../comfy/client.js';
import { logger } from '../logger.js';

/** ComfyUI lifecycle actions surfaced for the tray / operators. */
export function registerComfyRoutes(
  app: FastifyInstance,
  keeper: ComfyKeeper,
  comfy: ComfyClient,
): void {
  // Unload models / free VRAM without killing ComfyUI (quick way to reclaim GPU).
  app.post('/api/comfy/free', async () => {
    await comfy.freeMemory(true);
    logger.info('comfy VRAM freed via API');
    return { ok: true };
  });

  // Idle-shutdown then bring it back — a clean managed-mode restart.
  app.post('/api/comfy/restart', async (_req, reply) => {
    if (keeper.status().mode !== 'managed') {
      return reply.code(400).send({ error: 'comfy is external — cannot restart it' });
    }
    logger.info('comfy restart requested via API');
    await keeper.idleShutdown();
    await keeper.ensureUp();
    return { ok: true, up: keeper.isUp() };
  });
}
