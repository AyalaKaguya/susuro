#!/usr/bin/env node
import { chmod, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGatewayEmbeddingAdapter, MemoryConsolidationStore } from '../packages/core/dist/infra/memory/index.js';

const { values } = parseArgs({ options: {
  'dry-run': { type: 'boolean' },
  db: { type: 'string' },
  run: { type: 'string' },
  'embedding-url': { type: 'string' },
  help: { type: 'boolean' },
} });

if (values.help) {
  process.stdout.write('Usage: node scripts/sanitize-memory-identities.mjs [--dry-run] [--db PATH] [--run RUN_ID] [--embedding-url URL]\n');
  process.exit(0);
}

process.umask(0o077);
const database = path.resolve(values.db ?? fileURLToPath(new URL('../.run/memory/consolidation.sqlite', import.meta.url)));
const dryRun = values['dry-run'] ?? false;

async function snapshot(sourcePath, targetPath) {
  const file = await open(targetPath, 'wx', 0o600);
  await file.close();
  let source;
  try {
    source = new DatabaseSync(sourcePath, { readOnly: true });
    await backup(source, targetPath);
    await chmod(targetPath, 0o600);
  } catch (error) {
    await rm(targetPath, { force: true });
    throw error;
  } finally {
    source?.close();
  }
}

async function main() {
  if (!(await stat(database)).isFile()) throw new Error('The memory database path must point to an existing SQLite file');
  const temporary = dryRun ? await mkdtemp(path.join(tmpdir(), 'susuro-identity-dry-run-')) : undefined;
  const timestamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const backupPath = temporary ? path.join(temporary, 'snapshot.sqlite') : `${database}.bak-${timestamp}`;
  let store;
  try {
    await snapshot(database, backupPath);
    if (!dryRun) process.stderr.write(`Backup saved to ${backupPath}\n`);
    store = new MemoryConsolidationStore(dryRun ? backupPath : database);
    const embeddingUrl = values['embedding-url'];
    const apiKey = process.env.MEMORY_CLEANUP_EMBEDDING_API_KEY;
    const runs = await store.sanitizeMemoryIdentities({
      dryRun,
      runId: values.run,
      embed: embeddingUrl ? ({ model, texts }) => createGatewayEmbeddingAdapter({ baseUrl: embeddingUrl, model, apiKey }).embed(texts) : undefined,
    });
    process.stdout.write(`${JSON.stringify({ dryRun, ...(dryRun ? {} : { backupPath }), runs }, null, 2)}\n`);
  } finally {
    store?.close();
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
