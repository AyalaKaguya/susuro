import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { AuditEvent } from './types.js';

const SENSITIVE_KEY_RE = /(token|secret|password|api_key|apikey|authorization)/iu;

function sanitizeMeta(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[Truncated]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 32).map(item => sanitizeMeta(item, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : sanitizeMeta(entry, depth + 1);
  }
  return out;
}

/**
 * Append-only JSONL audit logger with automatic key redaction.
 */
export class AuditLogger {
  private pending: Promise<void> = Promise.resolve();
  private initializedDir: string | undefined;

  constructor(
    private getSettings: () => { enabled: boolean; auditDir: string },
  ) {}

  record(event: AuditEvent): void {
    const { enabled, auditDir } = this.getSettings();
    if (!enabled) return;

    const timestamp = event.ts ?? new Date().toISOString();
    const datePart = timestamp.slice(0, 10);
    const filePath = path.join(auditDir, `${datePart}.jsonl`);
    const payload = JSON.stringify({
      ts: timestamp,
      kind: event.kind,
      scopeId: event.scopeId,
      ...(event.userId !== undefined ? { userId: event.userId } : {}),
      ...(event.role !== undefined ? { role: event.role } : {}),
      action: event.action,
      allowed: event.allowed,
      reason: event.reason,
      ...(event.meta ? { meta: sanitizeMeta(event.meta) } : {}),
    });

    this.pending = this.pending
      .then(async () => {
        if (this.initializedDir !== auditDir) {
          await mkdir(auditDir, { recursive: true, mode: 0o700 });
          this.initializedDir = auditDir;
        }
        await appendFile(filePath, `${payload}\n`, { encoding: 'utf8', mode: 0o600 });
      })
      .catch(error => {
        process.stderr.write(
          `[susuro:audit] failed to write audit entry: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
  }

  async flush(): Promise<void> {
    await this.pending;
  }
}
