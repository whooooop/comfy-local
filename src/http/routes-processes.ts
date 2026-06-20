import type { FastifyInstance } from 'fastify';
import { listGlobalTargets, getGlobalTarget } from '../process/registry.js';
import { summarize } from '../process/manifest.js';

export function registerProcessRoutes(app: FastifyInstance): void {
  // Global processes only. Local ones are discovered by the agent from disk.
  app.get('/api/processes', async () => {
    return { processes: listGlobalTargets().map((t) => summarize(t.manifest)) };
  });

  app.get<{ Params: { id: string } }>('/api/processes/:id', async (req, reply) => {
    const target = getGlobalTarget(req.params.id);
    if (!target) return reply.code(404).send({ error: `unknown process: ${req.params.id}` });
    return target.manifest;
  });
}
