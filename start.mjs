import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const dshHome = process.env.DSH_HOME || fileURLToPath(new URL('./.run/dsh/', import.meta.url));
const dshBin = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/lib/bin.js'));
mkdirSync(dshHome, { recursive: true, mode: 0o700 });

// Keep the SDK input pipe open without exposing its RPC interface to the service caller.
const dsh = spawn(process.execPath, [
  dshBin, '--profile', 'sdk-minimal', '--patch', './cordis.patch.yml', ...process.argv.slice(2),
], {
  cwd: root, env: { ...process.env, DSH_HOME: dshHome }, stdio: ['pipe', 'inherit', 'inherit'],
});

const stop = signal => dsh.kill(signal);
const term = () => stop('SIGTERM');
const interrupt = () => stop('SIGINT');
process.on('SIGTERM', term);
process.on('SIGINT', interrupt);
dsh.on('error', error => {
  console.error('Could not start DSH process:', error.code ?? error.name);
  process.exitCode = 1;
});
dsh.on('close', (code, signal) => {
  process.off('SIGTERM', term);
  process.off('SIGINT', interrupt);
  process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
});
