/**
 * Per-project event bus for gateway events (runs, jobs, previews, approvals).
 * The SSE endpoint merges these with the engine's own stream.
 */

import { EventEmitter } from 'node:events';

export interface GatewayEvent {
  type: string;
  projectId: string;
  data: Record<string, unknown>;
  at: string;
}

const bus = new EventEmitter();
bus.setMaxListeners(200);

export function emit(projectId: string, type: string, data: Record<string, unknown> = {}): void {
  const event: GatewayEvent = { type, projectId, data, at: new Date().toISOString() };
  bus.emit(projectId, event);
  bus.emit('*', event);
}

export function subscribe(projectId: string, listener: (event: GatewayEvent) => void): () => void {
  bus.on(projectId, listener);
  return () => bus.off(projectId, listener);
}
