import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { DecisionLogRecord } from './types.js';

/**
 * Appends sanitized humanlike behavioral decisions as daily JSONL files under .run/audit/.
 */
export class HumanlikeDecisionLogger {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly auditDir?: string) {}

  record(entry: DecisionLogRecord): void {
    if (!this.auditDir) return;
    const day = new Date(entry.ts).toISOString().slice(0, 10);
    const filePath = path.join(this.auditDir, `humanlike-${day}.jsonl`);
    const line = `${JSON.stringify(entry)}\n`;

    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(path.dirname(filePath), { recursive: true });
        await appendFile(filePath, line, 'utf8');
      })
      .catch(() => {});
  }

  async flush(): Promise<void> {
    await this.writeChain.catch(() => {});
  }
}
