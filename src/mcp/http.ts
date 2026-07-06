import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { logger } from '../logger.js';
import { buildMcpServer } from './tools.js';
import type { StationMcpDeps } from './types.js';

/** Mount the MCP endpoint at `/mcp` on the station's Fastify app.
 *
 *  Sessions: a client POSTs `initialize` with no session id → we mint a
 *  transport (+ a fresh McpServer wired to the shared queue/keeper/comfy) and
 *  remember it by the `mcp-session-id` it returns. Later requests carry that id
 *  and reuse the same transport; DELETE (or a dropped connection) disposes it.
 *  Response mode is JSON (no long-lived SSE stream) — lighter, and our tools are
 *  plain request/response. The station's auth hook has already run, so remote
 *  callers are authenticated before reaching here. */
export function registerMcp(app: FastifyInstance, deps: StationMcpDeps): void {
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const onPost = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const sid = req.headers['mcp-session-id'] as string | undefined;
    let transport = sid ? transports.get(sid) : undefined;

    if (!transport) {
      if (!isInitializeRequest(req.body)) {
        reply.code(400).send({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'no valid session; send an initialize request first' },
          id: null,
        });
        return;
      }
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          transports.set(id, transport!);
          logger.info({ sessionId: id, sessions: transports.size }, 'mcp session opened');
        },
      });
      transport.onclose = (): void => {
        if (transport!.sessionId) {
          transports.delete(transport!.sessionId);
          logger.info({ sessionId: transport!.sessionId, sessions: transports.size }, 'mcp session closed');
        }
      };
      const server = buildMcpServer(deps);
      await server.connect(transport);
    }

    reply.hijack();
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };

  // GET (server->client SSE) and DELETE (end session) operate on an existing session.
  const onSessionRequest = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const sid = req.headers['mcp-session-id'] as string | undefined;
    const transport = sid ? transports.get(sid) : undefined;
    if (!transport) {
      reply.code(400).send({ error: 'unknown or missing mcp-session-id' });
      return;
    }
    reply.hijack();
    await transport.handleRequest(req.raw, reply.raw);
  };

  const wrap = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<void>) =>
    async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      try {
        await fn(req, reply);
      } catch (e) {
        logger.error({ err: (e as Error).message }, 'mcp request failed');
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { 'content-type': 'application/json' });
          reply.raw.end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null }),
          );
        }
      }
    };

  app.post('/mcp', wrap(onPost));
  app.get('/mcp', wrap(onSessionRequest));
  app.delete('/mcp', wrap(onSessionRequest));
}
