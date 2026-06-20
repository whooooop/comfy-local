import type { FastifyInstance } from 'fastify';
import type { ComfyKeeper } from '../comfy/keeper.js';
import { listKinds } from '../process/registry.js';
import { queue } from '../queue/store.js';

export function registerHealthRoutes(app: FastifyInstance, keeper: ComfyKeeper): void {
  app.get('/api/health', async () => {
    await keeper.forceCheck();
    const status = keeper.status();
    const tasks = queue.list();
    const counts = tasks.reduce<Record<string, number>>((acc, t) => {
      acc[t.status] = (acc[t.status] ?? 0) + 1;
      return acc;
    }, {});
    return {
      server: 'ok' as const,
      comfy: status.up ? 'up' : 'down',
      keeper: status,
      url: keeper.url(),
      queue: { total: tasks.length, ...counts },
    };
  });

  app.get('/api/pipelines', async () => {
    return { kinds: listKinds() };
  });
}
