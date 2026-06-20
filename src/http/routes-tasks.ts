import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { queue } from '../queue/store.js';
import { TERMINAL_STATUSES } from '../queue/types.js';
import {
  getPipeline,
  getGlobalTarget,
  registerTarget,
  loadManifestFromPath,
  loadInlineManifest,
} from '../process/registry.js';
import { bus } from '../bus.js';
import type { Runner } from '../queue/runner.js';
import { repoRoot } from '../paths.js';
import { logger } from '../logger.js';

interface ResolveError {
  code: number;
  error: string;
}

/** Resolve a request body that selects a process to a registry `kind`.
 *  Exactly one of processId (global) / processPath (local abs) / manifest (inline). */
async function resolveKind(body: {
  processId?: string;
  processPath?: string;
  manifest?: unknown;
}): Promise<{ kind: string } | ResolveError> {
  const selectors = [body.processId, body.processPath, body.manifest].filter(
    (v) => v !== undefined && v !== null,
  );
  if (selectors.length !== 1) {
    return { code: 400, error: 'provide exactly one of: processId | processPath | manifest' };
  }

  try {
    if (body.processId) {
      const target = getGlobalTarget(body.processId);
      if (!target) return { code: 404, error: `unknown process: ${body.processId}` };
      return { kind: registerTarget(target) };
    }
    if (body.processPath) {
      if (!path.isAbsolute(body.processPath)) {
        return { code: 400, error: 'processPath must be an absolute path' };
      }
      const target = await loadManifestFromPath(body.processPath, 'local');
      return { kind: registerTarget(target) };
    }
    // inline manifest — workflow paths resolve from repoRoot unless absolute.
    const target = loadInlineManifest(body.manifest, repoRoot);
    return { kind: registerTarget(target) };
  } catch (err) {
    if (err instanceof z.ZodError) {
      return { code: 400, error: `invalid manifest: ${err.issues.map((i) => i.message).join('; ')}` };
    }
    return { code: 400, error: (err as Error).message };
  }
}

/** Validate params + preflight; optionally enqueue. Shared by all entry points. */
async function submit(
  kind: string,
  params: unknown,
  runner: Runner,
  reply: FastifyReply,
  opts: { validateOnly?: boolean } = {},
): Promise<unknown> {
  const pipeline = getPipeline(kind);
  if (!pipeline) return reply.code(404).send({ error: `unknown pipeline: ${kind}` });

  let input: unknown;
  try {
    input = pipeline.validateInput(params ?? {});
  } catch (err) {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'invalid input', issues: err.issues });
    }
    return reply.code(400).send({ error: (err as Error).message });
  }

  if (pipeline.preflight) {
    try {
      await pipeline.preflight(input, { repoRoot });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  }

  if (opts.validateOnly) {
    return reply.code(200).send({ ok: true, kind, input });
  }

  const conflictKey = pipeline.conflictKey?.(input) ?? JSON.stringify(input);
  if (queue.hasNonTerminalWithKey(kind, conflictKey)) {
    return reply.code(409).send({ error: 'task already in progress', conflictKey });
  }

  const task = queue.add({ kind, input, conflictKey });
  bus.emit({ type: 'task-queued', taskId: task.id, payload: task });
  runner.notifyEnqueue();
  return reply.code(202).send({ taskId: task.id, status: task.status });
}

const SelectBody = z.object({
  processId: z.string().optional(),
  processPath: z.string().optional(),
  manifest: z.unknown().optional(),
  params: z.unknown().optional(),
  validateOnly: z.boolean().optional(),
});

export function registerTaskRoutes(app: FastifyInstance, runner: Runner): void {
  // Convenience: run a GLOBAL process by id; body = params.
  app.post<{ Params: { processId: string }; Body: unknown }>(
    '/api/tasks/:processId',
    async (req, reply) => {
      const target = getGlobalTarget(req.params.processId);
      if (!target) return reply.code(404).send({ error: `unknown process: ${req.params.processId}` });
      const kind = registerTarget(target);
      return submit(kind, req.body, runner, reply);
    },
  );

  // Universal: { processId | processPath | manifest, params }.
  app.post('/api/tasks', async (req, reply) => {
    const parsed = SelectBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const resolved = await resolveKind(parsed.data);
    if ('error' in resolved) return reply.code(resolved.code).send({ error: resolved.error });
    return submit(resolved.kind, parsed.data.params, runner, reply);
  });

  // Fast path for the /generate skill; supports validateOnly dry-run.
  app.post('/api/generate', async (req, reply) => {
    const parsed = SelectBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const resolved = await resolveKind(parsed.data);
    if ('error' in resolved) return reply.code(resolved.code).send({ error: resolved.error });
    return submit(resolved.kind, parsed.data.params, runner, reply, {
      validateOnly: parsed.data.validateOnly,
    });
  });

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
