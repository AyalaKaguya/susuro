import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { trafficMessageKey, type TrafficSample } from './traffic-store.js';

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function listFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter(file => file.isFile())
      .map(file => file.name)
      .sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function readLegacyFile(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return '';
    throw error;
  }
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function parseRecord(raw: string): Record<string, unknown> | undefined {
  try {
    return objectRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function messageId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (!/^-?[1-9]\d{0,15}$/u.test(String(value))) return undefined;
  return Number.isSafeInteger(Number(value)) ? String(Number(value)) : undefined;
}

function timelineScope(file: string): string | undefined {
  const match = /^(group|private)_([1-9]\d*)\.json$/u.exec(file);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return undefined;
  return match[1] === 'private' ? `private:${match[2]}` : match[2];
}

/** Recover the known portion of legacy traffic without storing message bodies. */
export async function readTrafficBackfill(
  awarenessDir: string,
  auditDir: string,
  botId: number,
  cutoff: number,
  notBefore: number,
): Promise<TrafficSample[]> {
  const samples: TrafficSample[] = [];
  const deduped = new Set<string>();
  const withinWindow = (ts: unknown): ts is number => typeof ts === 'number'
    && Number.isSafeInteger(ts) && ts > 0 && ts >= notBefore && ts < cutoff;
  const add = (sample: TrafficSample) => {
    if (sample.key) {
      const key = `${sample.kind}:${sample.key}`;
      if (deduped.has(key)) return;
      deduped.add(key);
    }
    samples.push(sample);
  };

  for (const file of await listFiles(awarenessDir)) {
    const scopeId = timelineScope(file);
    if (!scopeId) continue;
    const timeline = parseRecord(await readLegacyFile(path.join(awarenessDir, file)))?.timeline;
    if (!Array.isArray(timeline)) continue;

    for (const item of timeline) {
      const row = objectRecord(item);
      if (!row || !withinWindow(row.ts) || !Number.isSafeInteger(row.userId) || Number(row.userId) <= 0) continue;
      const own = row.userId === botId;
      const id = typeof row.id === 'string' ? row.id : '';
      const actualId = messageId(row.messageId) ?? messageId(id.replace(/^(?:hist|bot)-/u, ''));
      if (row.kind === 'message' && !own && row.isBot !== true) {
        const key = actualId ? trafficMessageKey(scopeId, actualId)
          : /^in-\d+-\d+$/u.test(id) ? trafficMessageKey(`legacy-timeline:${scopeId}`, id) : undefined;
        if (key) add({ kind: 'inbound', ts: row.ts, key });
      } else if (row.kind === 'bot_reply' && own && actualId) {
        // A synthetic bot reply can have no confirmed delivery receipt.
        add({ kind: 'outbound', ts: row.ts, key: trafficMessageKey(scopeId, actualId) });
      }
    }
  }

  const firstDate = new Date(notBefore).toISOString().slice(0, 10);
  const lastDate = new Date(cutoff).toISOString().slice(0, 10);
  for (const file of await listFiles(auditDir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(file)) continue;
    const date = file.slice(0, 10);
    if (date < firstDate || date > lastDate) continue;
    const lines = (await readLegacyFile(path.join(auditDir, file))).split('\n');
    for (const [index, line] of lines.entries()) {
      const row = parseRecord(line);
      if (!row || row.allowed !== false || (row.kind !== 'firewall_inbound' && row.kind !== 'firewall_outbound')) continue;
      const ts = typeof row.ts === 'string' ? Date.parse(row.ts) : undefined;
      if (!withinWindow(ts)) continue;
      add({ kind: 'blocked', ts, key: trafficMessageKey(`legacy-audit:${file}`, String(index)) });

      const meta = objectRecord(row.meta);
      const id = messageId(meta?.messageId);
      if (row.kind === 'firewall_inbound' && meta?.kind === 'message' && id && typeof row.scopeId === 'string') {
        add({ kind: 'inbound', ts, key: trafficMessageKey(row.scopeId, id) });
      }
    }
  }
  return samples;
}
