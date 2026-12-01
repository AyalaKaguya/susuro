import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AcpBridge,
  AwarenessEngine,
  ConfigService,
  FirewallEngine,
  OneBotClient,
  PermissionEngine,
  SandboxManager,
  StdioAcpClient,
  collectRuntimeAllowedTools,
} from '@susuro/core';

const baseDir = process.env.SUSURO_ROOT?.trim()
  ? path.resolve(process.env.SUSURO_ROOT.trim())
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const configService = new ConfigService({ baseDir });
const initial = configService.get();

const onebot = new OneBotClient(initial.qq);
const permission = new PermissionEngine(configService);
const firewall = new FirewallEngine(configService, permission.audit);
const awareness = new AwarenessEngine(configService, onebot);
const sandbox = new SandboxManager(() => configService.get().sandbox, permission.audit);
const acp = new StdioAcpClient(
  initial.acp,
  (ctx, req) => permission.evaluateToolPermission(ctx, req),
  { getFeatureAllowedTools: () => collectRuntimeAllowedTools(configService.get()) },
);
const bridge = new AcpBridge(configService, onebot, acp, awareness, permission, sandbox, firewall);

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
