import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { queue } from '../queue/store.js';
import { TERMINAL_STATUSES } from '../queue/types.js';
import { getGlobalTarget, registerTarget } from '../process/registry.js';
import type { Runner } from '../queue/runner.js';
import { logger } from '../logger.js';
import { queueSummary } from '../queue/summary.js';
import { resolveKind, submitTask } from '../tasks/submit-service.js';
import { resolveArtifact } from '../tasks/result.js';
import type { TaskSelector, TaskSubmitOptions, TaskSubmitOutcome } from '../tasks/types.js';

/** Map a service outcome onto a Fastify reply (validate → 200, queued → 202). */
function sendOutcome(reply: FastifyReply, outcome: TaskSubmitOutcome): FastifyReply {
  if (!outcome.ok) {
    const body: Record<string, unknown> = { error: outcome.error };
    if (outcome.issues) body.issues = outcome.issues;
    return reply.code(outcome.code).send(body);
  }
  if (outcome.kind === 'validated') {
    return reply.code(200).send({ ok: true, input: outcome.input });
  }
  const t = outcome.task;
  return reply.code(202).send({
    taskId: t.id,
    status: t.status,
    label: t.label,
    resourceType: t.resourceType,
    estimateMs: t.estimateMs,
    estimateSource: t.estimateSource,
  });
}

/** Resolve + submit in one shot, mapping to a reply. */
async function submitToReply(
  sel: TaskSelector,
  params: unknown,
  runner: Runner,
  reply: FastifyReply,
  opts: TaskSubmitOptions = {},
): Promise<FastifyReply> {
  const resolved = await resolveKind(sel);
  if (!resolved.ok) return reply.code(resolved.code).send({ error: resolved.error });
  const outcome = await submitTask(resolved.kind, params, runner, opts);
  return sendOutcome(reply, outcome);
}

const SelectBody = z.object({
  processId: z.string().optional(),
  processPath: z.string().optional(),
  manifest: z.unknown().optional(),
  params: z.unknown().optional(),
  label: z.string().optional(),
  validateOnly: z.boolean().optional(),
});

export function registerTaskRoutes(app: FastifyInstance, runner: Runner): void {
  // Convenience: run a GLOBAL process by id; body = params (optional `label`).
  app.post<{ Params: { processId: string }; Body: unknown }>(
    '/api/tasks/:processId',
    async (req, reply) => {
      const target = getGlobalTarget(req.params.processId);
      if (!target) return reply.code(404).send({ error: `unknown process: ${req.params.processId}` });
      const kind = registerTarget(target);
      // body is the params object; lift an optional `label` out of it.
      let label: string | undefined;
      let params: unknown = req.body;
      if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
        const { label: l, ...rest } = req.body as Record<string, unknown>;
        if (typeof l === 'string') label = l;
        params = rest;
      }
      const outcome = await submitTask(kind, params, runner, { label });
      return sendOutcome(reply, outcome);
    },
  );

  // Universal: { processId | processPath | manifest, params, label }.
  app.post('/api/tasks', async (req, reply) => {
    const parsed = SelectBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    return submitToReply(parsed.data, parsed.data.params, runner, reply, { label: parsed.data.label });
  });

  // Fast path for the operator; supports validateOnly dry-run.
  app.post('/api/generate', async (req, reply) => {
    const parsed = SelectBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    return submitToReply(parsed.data, parsed.data.params, runner, reply, {
      validateOnly: parsed.data.validateOnly,
      label: parsed.data.label,
    });
  });

  // Clear the ENTIRE queue (abort active + drop all + clear ComfyUI's queue).
  // Operator flood-cleanup. The station stays the single gateway to ComfyUI.
  const clearAll = async (): Promise<{ ok: true; removed: number }> => {
    const removed = runner.clearAll();
    logger.info({ removed }, 'queue cleared via API');
    return { ok: true, removed };
  };
  app.delete('/api/tasks', clearAll);
  app.post('/api/tasks/clear', clearAll);

  // Human-readable queue summary — "что сейчас в очереди?".
  app.get('/api/queue', async () => queueSummary());

  app.get<{ Querystring: { kind?: string } }>('/api/tasks', async (req) => {
    const { kind } = req.query;
    const list = queue.list();
    return { tasks: kind ? list.filter((t) => t.kind === kind) : list };
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
    const t = queue.byId(req.params.id);
    if (!t) return reply.code(404).send({ error: 'not found' });
    return t;
  });

  // Stream a finished task's artifact. This is how a REMOTE client gets the
  // bytes: `result.file` is a path on the station's disk and means nothing to
  // anyone else. Auth is already enforced by the global onRequest hook.
  app.get<{ Params: { id: string }; Querystring: { download?: string } }>(
    '/api/tasks/:id/result',
    async (req, reply) => {
      const outcome = resolveArtifact(req.params.id);
      if (!outcome.ok) return reply.code(outcome.code).send({ error: outcome.error });

      const { absPath, bytes, mime } = outcome.artifact;
      // Quotes and control chars would break the header; the basename is ours,
      // but templates put user params in filenames, so strip them anyway.
      const filename = path.basename(absPath).replace(/["\\\r\n]/g, '_');
      const disposition = req.query.download ? 'attachment' : 'inline';
      reply.header('content-type', mime);
      reply.header('content-length', bytes);
      reply.header('content-disposition', `${disposition}; filename="${filename}"`);
      return reply.send(fs.createReadStream(absPath));
    },
  );

  app.post<{ Params: { id: string } }>('/api/tasks/:id/cancel', async (req, reply) => {
    const t = queue.byId(req.params.id);
    if (!t) return reply.code(404).send({ error: 'not found' });
    if (TERMINAL_STATUSES.has(t.status)) {
      return reply.code(409).send({ error: `task is ${t.status}` });
    }
    const ok = runner.cancel(req.params.id);
    logger.info({ taskId: req.params.id, ok }, 'task cancel requested');
    return { ok };
  });
}
