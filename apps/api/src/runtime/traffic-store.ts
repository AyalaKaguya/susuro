import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { MessageTrafficResponse } from '@susuro/contracts';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const TRAFFIC_RETENTION_MS = 30 * DAY_MS;

export interface TrafficSample {
  readonly kind: 'inbound' | 'outbound' | 'blocked';
  readonly ts: number;
  readonly key?: string;
}

export function trafficMessageKey(scopeId: string, messageId: string): string {
  return createHash('sha256').update(JSON.stringify([scopeId, messageId])).digest('hex');
}

/** Stores traffic metadata independently of the recent event feed. */
export class MessageTrafficStore {
  private readonly db: DatabaseSync;
  private readonly insert: StatementSync;
  private readonly selectBuckets: StatementSync;
  private readonly pruneOlderThan: StatementSync;
  private lastPrune = 0;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS traffic (
        kind TEXT NOT NULL CHECK(kind IN ('inbound', 'outbound', 'blocked')),
        ts INTEGER NOT NULL,
        event_key TEXT,
        UNIQUE(kind, event_key)
      );
      CREATE INDEX IF NOT EXISTS traffic_ts ON traffic(ts);
      CREATE TABLE IF NOT EXISTS migrations (
        name TEXT PRIMARY KEY
      );
      `);
      this.insert = this.db.prepare('INSERT OR IGNORE INTO traffic (kind, ts, event_key) VALUES (?, ?, ?)');
      this.selectBuckets = this.db.prepare(`
      SELECT (ts / 60000) * 60000 AS ts,
        sum(kind = 'inbound') AS inbound,
        sum(kind = 'outbound') AS outbound,
        sum(kind = 'blocked') AS blocked
      FROM traffic
      WHERE ts >= ? AND ts <= ?
      GROUP BY ts / 60000
      ORDER BY ts / 60000
      `);
      this.pruneOlderThan = this.db.prepare('DELETE FROM traffic WHERE ts < ?');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  needsBackfill(): boolean {
    return this.db.prepare("SELECT 1 FROM migrations WHERE name = 'legacy-traffic-v1'").get() === undefined;
  }

  backfill(samples: readonly TrafficSample[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.needsBackfill()) {
        for (const sample of samples) this.record(sample);
        this.db.exec("INSERT INTO migrations VALUES ('legacy-traffic-v1')");
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  record(sample: TrafficSample): void {
    this.insert.run(sample.kind, sample.ts, sample.key ?? null);
  }

  snapshot(asOf = Date.now()): MessageTrafficResponse {
    const minute = Math.floor(asOf / MINUTE_MS) * MINUTE_MS;
    return {
      asOf,
      buckets: this.selectBuckets.all(minute - DAY_MS + MINUTE_MS, asOf).map(row => ({
        ts: Number(row.ts),
        inbound: Number(row.inbound),
        outbound: Number(row.outbound),
        blocked: Number(row.blocked),
      })),
    };
  }

  prune(now = Date.now()): void {
    if (this.lastPrune !== 0 && now - this.lastPrune < DAY_MS) return;
    this.pruneOlderThan.run(now - TRAFFIC_RETENTION_MS);
    this.lastPrune = now;
  }

  close(): void {
    this.db.close();
  }
}
