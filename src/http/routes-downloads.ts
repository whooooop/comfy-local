import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DownloadManager } from '../models/download.js';

const DownloadBody = z.object({
  url: z.string().url(),
  type: z.string(),
  filename: z.string().optional(),
  token: z.string().optional(),
});

/** REST parity for model downloads (the MCP `download_model` tool is the primary
 *  interface; these mirror it for scripts and debugging). */
export function registerDownloadRoutes(app: FastifyInstance, downloads: DownloadManager): void {
  app.post('/api/models/download', async (req, reply) => {
    if (!downloads.enabled) {
      return reply.code(503).send({ error: 'downloads disabled: ComfyUI models dir is unknown' });
    }
    const parsed = DownloadBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    try {
      const s = downloads.start(parsed.data);
      return reply.code(202).send({ downloadId: s.id, filename: s.filename, dest: s.dest, status: s.status });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get('/api/downloads', async () => ({ downloads: downloads.list() }));

  app.get<{ Params: { id: string } }>('/api/downloads/:id', async (req, reply) => {
    const s = downloads.get(req.params.id);
    if (!s) return reply.code(404).send({ error: 'not found' });
    return s;
  });
}
