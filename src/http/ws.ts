import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { bus } from '../bus.js';
import { queue } from '../queue/store.js';
import { listKinds } from '../process/registry.js';
import type { ComfyKeeper } from '../comfy/keeper.js';

export function registerWsHub(app: FastifyInstance, keeper: ComfyKeeper): void {
  app.get('/ws', { websocket: true }, (socket: WebSocket) => {
    // Subscribe BEFORE the force-check: if forceCheck emits comfy-up/down the
    // client receives it through the bus.
    const unsubscribe = bus.subscribe((event) => {
      sendJson(socket, event);
    });
    socket.on('close', () => unsubscribe());
    socket.on('error', () => unsubscribe());

    // Forced ping instead of cached keeper.isUp() — the health-loop detects a
    // crash only after failLimit*intervalMs (~15s); until then the snapshot lies.
    void keeper.forceCheck().then((up) => {
      sendJson(socket, {
        type: 'snapshot',
        payload: {
          tasks: queue.list(),
          comfyUp: up,
          pipelines: listKinds(),
        },
      });
    });
  });
}

function sendJson(socket: WebSocket, value: unknown): void {
  if (socket.readyState !== socket.OPEN) return;
  try {
    socket.send(JSON.stringify(value));
  } catch {
    // ignore — listener removed on close
  }
}
