import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const credentialError = 'Unable to access the protected Provider credential store';

function directory(): string {
  const dataHome = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(dataHome, 'susuro', 'provider-credentials');
}

function credentialPath(providerId: string, baseUrl: string): string {
  const origin = new URL(baseUrl).href.replace(/\/+$/u, '');
  const binding = createHash('sha256').update(JSON.stringify([providerId, origin])).digest('hex');
  return path.join(directory(), binding);
}

async function windowsProtectedData(value: Buffer, action: 'Protect' | 'Unprotect'): Promise<Buffer> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" +
      action + '($data, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const command = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const child = spawn(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => child.kill(), 10_000);
    const output: Buffer[] = [];
    child.stdout.on('data', (data: Buffer) => output.push(data));
    child.on('error', () => reject(new Error(credentialError)));
    child.stdin.on('error', () => reject(new Error(credentialError)));
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || output.length === 0) reject(new Error(credentialError));
      else resolve(Buffer.from(Buffer.concat(output).toString('ascii'), 'base64'));
    });
    child.stdin.end(value.toString('base64'));
  });
}

export async function readProviderCredential(providerId: string, baseUrl: string): Promise<string | undefined> {
  try {
    const contents = await readFile(credentialPath(providerId, baseUrl));
    const decoded = process.platform === 'win32' ? await windowsProtectedData(contents, 'Unprotect') : contents;
    return decoded.toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(credentialError);
  }
}

export async function writeProviderCredential(providerId: string, baseUrl: string, credential: string | null): Promise<void> {
  const target = credentialPath(providerId, baseUrl);
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    if (credential === null) {
      await rm(target, { force: true });
      return;
    }
    await mkdir(directory(), { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(credential, 'utf8');
    const protectedBytes = process.platform === 'win32' ? await windowsProtectedData(bytes, 'Protect') : bytes;
    await writeFile(temp, protectedBytes, { mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } catch {
    throw new Error(credentialError);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}
