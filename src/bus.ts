import { EventEmitter } from 'node:events';
import type { Task } from './queue/types.js';

export type ServerEvent =
  | { type: 'snapshot'; payload: { tasks: Task[]; comfyUp: boolean; pipelines: string[] } }
  | { type: 'task-queued'; taskId: string; payload: Task }
  | { type: 'task-started'; taskId: string; payload: Task }
  | { type: 'task-progress'; taskId: string; payload: { progress: Task['progress'] } }
  | { type: 'task-done'; taskId: string; payload: Task }
  | { type: 'task-error'; taskId: string; payload: Task }
  | { type: 'task-cancelled'; taskId: string; payload: Task }
  | { type: 'task-removed'; taskId: string }
  | { type: 'comfy-down'; payload: { reason: string; mode: 'managed' | 'external' } }
  | { type: 'comfy-up'; payload: { url: string } }
  | { type: 'comfy-restarting'; payload: { attempt: number } };

export type BusListener = (event: ServerEvent) => void;

class Bus {
  private readonly em = new EventEmitter();

  emit(event: ServerEvent): void {
    this.em.emit('event', event);
  }

  subscribe(listener: BusListener): () => void {
    this.em.on('event', listener);
    return () => this.em.off('event', listener);
  }
}

export const bus = new Bus();
