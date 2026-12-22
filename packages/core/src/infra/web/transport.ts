import dns from 'node:dns';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';

export const MAX_READ_MS = 30_000;
export const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const decoders = new Map([
  ['gzip', promisify(gunzip)], ['br', promisify(brotliDecompress)], ['deflate', promisify(inflate)],
]);
const denied = new BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) denied.addSubnet(ip, prefix);
for (const [ip, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) denied.addSubnet(ip, prefix, 'ipv6');

export class ReadError extends Error {}

function isPublic({ address, family }: dns.LookupAddress): boolean {
  if (family === 4) return isIP(address) === 4 && !denied.check(address);
  // Global unicast only. This also excludes IPv4-mapped and link-local addresses.
  return family === 6 && isIP(address) === 6 && /^[23][0-9a-f]{3}:/iu.test(address)
    && !denied.check(address, 'ipv6');
}

// Supply the vetted answers directly to the socket, with no second DNS lookup.
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true, order: 'ipv4first' }, (error, addresses) => {
    if (error) return callback(error, '');
    if (!addresses.length || !addresses.every(isPublic)) return callback(new ReadError('仅允许访问公网地址'), '');
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

export function validateTarget(url: URL): void {
  const host = url.hostname;
  // Node skips custom socket lookups for literal IPs. Only accept DNS names.
  if (url.href.length > 4096 || url.protocol !== 'https:' || url.port || url.username || url.password
    || !host.includes('.') || host.endsWith('.') || host.startsWith('[') || isIP(host)
    || /(?:^|\.)(?:localhost|localdomain|local|internal|lan|home\.arpa)$/iu.test(host)) {
    throw new ReadError('仅允许使用无凭据的公网 HTTPS 域名（端口 443）');
  }
}

/** One bounded GET. The caller authorizes each hop, including browser subresources. */
export async function fetchPublicResource(url: URL, options: {
  signal: AbortSignal;
  maxBytes: number;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  validateTarget(url);
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) throw new ReadError('无效的读取上限');
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(MAX_READ_MS)]);
  signal.throwIfAborted();
  const headers: Record<string, string> = { 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'Susuro/0.4' };
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (/^(?:accept|accept-language|user-agent)$/iu.test(name)) headers[name.toLowerCase()] = value;
  }
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    https.get(url, {
      agent: false, lookup: publicLookup, headers, signal, rejectUnauthorized: true, maxHeaderSize: 32_768,
    }, resolve).once('error', reject);
  });
  const status = response.statusCode ?? 0;
  try {
    if (REDIRECTS.has(status)) return { status, headers: response.headers, body: Buffer.alloc(0) };
    const encoding = response.headers['content-encoding']?.toLowerCase();
    const decode = encoding ? decoders.get(encoding) : undefined;
    if (encoding && encoding !== 'identity' && !decode) throw new ReadError('网页返回了不支持的压缩格式');
    const tooLarge = new ReadError('网页资源超过读取上限');
    if (Number(response.headers['content-length']) > options.maxBytes) throw tooLarge;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > options.maxBytes) throw tooLarge;
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks, size);
    const body = decode ? await decode(raw, { maxOutputLength: options.maxBytes }) : raw;
    signal.throwIfAborted();
    const resultHeaders = { ...response.headers, 'content-length': String(body.length) };
    delete resultHeaders['content-encoding'];
    delete resultHeaders['transfer-encoding'];
    return { status, headers: resultHeaders, body };
  } finally {
    response.destroy();
  }
}
