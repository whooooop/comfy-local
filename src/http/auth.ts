import type { FastifyInstance } from 'fastify';
import { logger } from '../logger.js';

/** Loopback source addresses are trusted without a token — the local operator
 *  and same-host agents talk to the station freely. Everything arriving from
 *  another host is "remote" and must authenticate. */
function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr.startsWith('127.')
  );
}

/** Constant-time-ish string compare (length-independent enough for a shared
 *  secret; avoids the trivial early-exit of `===`). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Guard every request: loopback is free, remote needs `Bearer <token>`.
 *  If no token is configured, remote requests are refused (503) rather than
 *  silently served — the LAN never sees an unauthenticated surface. */
export function registerAuth(app: FastifyInstance, token: string | undefined): void {
  app.addHook('onRequest', async (req, reply) => {
    if (isLoopback(req.socket.remoteAddress ?? undefined)) return;

    if (!token) {
      logger.warn({ ip: req.socket.remoteAddress, url: req.url }, 'remote request refused — no auth token configured');
      return reply.code(503).send({ error: 'remote access disabled: station has no auth token configured' });
    }

    const header = req.headers['authorization'];
    const expected = `Bearer ${token}`;
    if (typeof header !== 'string' || !safeEqual(header, expected)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });
}
