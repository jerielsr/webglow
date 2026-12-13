export type NetworkLogLevel = 'info' | 'warn' | 'error';

export interface NetworkLogEntry {
  id: number;
  timestamp: string;
  level: NetworkLogLevel;
  category: 'inbound' | 'wled' | 'artnet' | 'system';
  message: string;
  source?: string;
  method?: string;
  route?: string;
  status?: number;
  durationMs?: number;
}

/** Bounded, in-memory diagnostics. Request bodies, query strings and credentials are never recorded. */
export class NetworkLogStore {
  private readonly entries: NetworkLogEntry[] = [];
  private nextId = 1;

  add(entry: Omit<NetworkLogEntry, 'id' | 'timestamp'>): NetworkLogEntry {
    const saved = { ...entry, id: this.nextId++, timestamp: new Date().toISOString() };
    this.entries.push(saved);
    if (this.entries.length > 1_000) this.entries.splice(0, this.entries.length - 1_000);
    return saved;
  }

  list(limit = 200): NetworkLogEntry[] {
    return this.entries.slice(-Math.max(1, Math.min(1_000, limit))).reverse().map((entry) => ({ ...entry }));
  }

  clear(): void {
    this.entries.length = 0;
  }
}
