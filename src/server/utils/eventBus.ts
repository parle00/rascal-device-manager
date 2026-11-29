import { EventEmitter } from 'node:events';
import type { OperationDto, WifiStatusDto } from '@shared/types';

/**
 * In-process domain event bus. Services publish state changes here; a future
 * WebSocket / SignalR gateway can subscribe and push them to clients without
 * touching the services themselves.
 */
export interface DomainEvents {
  'operation.updated': OperationDto;
  'wifi.status.changed': Pick<WifiStatusDto, 'state' | 'ssid'>;
  'wifi.scan.completed': { count: number; at: string };
  'ap.config.changed': { changedFields: string[] };
  'ap.state.changed': { state: string };
  'system.power': { action: 'reboot' | 'shutdown'; simulated: boolean };
  'auth.login': { username: string; ip: string | null };
  'internet.changed': { status: string; key: string | null };
  'time.synced': { at: string };
}

export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  publish<K extends keyof DomainEvents>(event: K, payload: DomainEvents[K]): void {
    this.emitter.emit(event, payload);
  }

  subscribe<K extends keyof DomainEvents>(event: K, handler: (payload: DomainEvents[K]) => void): () => void {
    this.emitter.on(event, handler);
    return () => this.emitter.off(event, handler);
  }
}
