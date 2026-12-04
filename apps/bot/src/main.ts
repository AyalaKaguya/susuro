import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCoreRuntime } from '@susuro/core';

const baseDir = process.env.SUSURO_ROOT?.trim()
  ? path.resolve(process.env.SUSURO_ROOT.trim())
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const runtime = createCoreRuntime({ baseDir });
const { configService, onebot, permission, acp, bridge } = runtime;

configService.on('change', updated => {
  onebot.updateConfig(updated.qq);
  acp.reconfigure(updated.acp);
  process.stderr.write('[susuro:config] reloaded susuro.toml\n');
});

configService.startWatch();
bridge.start();
onebot.start();

process.stderr.write(
  `[susuro] started ${JSON.stringify(configService.getRedactedSummary())}\n`,
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stderr.write(`[susuro] shutting down on ${signal}\n`);
  configService.stopWatch();
  await bridge.stop();
  await acp.stop();
  await onebot.stop();
  await permission.audit.flush();
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
