import { asRecord } from '../../onebot/protocol.js';
import { normalizeOpenAiUrl } from './client.js';

export const MAX_GENERATED_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_GENERATION_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4 + 64 * 1024;

export const IMAGE_SIZES = ['1024x1024', '1536x1024', '1024x1536'] as const;

export class ImageGenerationError extends Error {}

export type ImageReferencePriority = 'primary' | 'supporting';

export type ImageReferenceInput = { readonly label?: string; readonly priority?: ImageReferencePriority } & (
  | { readonly type: 'member_persona'; readonly userRef: string }
  | { readonly type: 'user_avatar'; readonly userRef: string }
  | { readonly type: 'chat_asset'; readonly assetRef: string }
  | { readonly type: 'workspace_path'; readonly path: string }
);

export function imageReferenceKey(ref: ImageReferenceInput): string {
  if (ref.type === 'workspace_path') return `workspace_path:${ref.path}`;
  if (ref.type === 'chat_asset') return `chat_asset:${ref.assetRef}`;
  return `${ref.type}:${ref.userRef}`;
}

export interface ImageGenerationRequest {
  readonly prompt: string;
  readonly size?: typeof IMAGE_SIZES[number];
  readonly sourcePath?: string;
  readonly referenceImages?: readonly ImageReferenceInput[];
  readonly inheritReferences?: boolean;
}

export interface ImageGenerationEndpoint {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
}

export interface WorkspaceRasterImage {
  readonly bytes: Buffer;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}

export type ImageGenerationOutcome =
  | { readonly status: 'ready'; readonly path: string }
  | { readonly status: 'failed'; readonly error: string };

export function rasterImageMime(bytes: Buffer): WorkspaceRasterImage['mimeType'] | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

function imageBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  // The Codex relay's chat endpoint and its OpenAI-compatible Images API share an origin.
  if (/^\/backend-api(?:\/codex)?\/*$/u.test(url.pathname)) url.pathname = '/v1';
  return url.href;
}

async function readResponse(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new ImageGenerationError('生图服务未返回图片');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new ImageGenerationError('生图服务返回的内容超过大小限制');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

function imageBytes(base64: unknown): Buffer {
  if (typeof base64 !== 'string' || !base64.length || base64.length > Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4
    || base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(base64)) {
    throw new ImageGenerationError('生图服务未返回有效图片');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_GENERATED_IMAGE_BYTES || bytes.toString('base64') !== base64) {
    throw new ImageGenerationError('生图服务未返回有效图片');
  }
  return bytes;
}

export async function requestGeneratedImage(
  endpoint: ImageGenerationEndpoint,
  request: ImageGenerationRequest,
  sources: WorkspaceRasterImage | readonly WorkspaceRasterImage[] | undefined,
  signal: AbortSignal,
): Promise<WorkspaceRasterImage> {
  const sourceList = !sources ? [] : Array.isArray(sources) ? sources : [sources];
  const hasSource = sourceList.length > 0;
  const baseUrl = imageBaseUrl(endpoint.baseUrl);
  const url = normalizeOpenAiUrl(baseUrl, hasSource ? 'images/edits' : 'images/generations');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`;
  const fields = {
    model: endpoint.model,
    prompt: request.prompt,
    n: '1',
    size: request.size ?? (hasSource ? 'auto' : '1024x1024'),
    quality: hasSource ? 'high' : 'medium',
    output_format: 'png',
  };
  let body: BodyInit;
  if (sourceList.length === 1) {
    const source = sourceList[0]!;
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    const extension = source.mimeType === 'image/jpeg' ? 'jpg' : source.mimeType.split('/')[1];
    form.set('image', new Blob([new Uint8Array(source.bytes)], { type: source.mimeType }), `image.${extension}`);
    body = form;
  } else if (sourceList.length > 1) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    for (let i = 0; i < sourceList.length; i += 1) {
      const source = sourceList[i]!;
      const extension = source.mimeType === 'image/jpeg' ? 'jpg' : source.mimeType.split('/')[1];
      form.append('image[]', new Blob([new Uint8Array(source.bytes)], { type: source.mimeType }), `image-${i + 1}.${extension}`);
    }
    body = form;
  } else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify({ ...fields, n: 1 });
  }

  const response = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 402 || response.status === 403) {
      throw new ImageGenerationError(`生图供应商拒绝请求（HTTP ${response.status}），请检查 Images 接口权限和计费`);
    }
    throw new ImageGenerationError(`生图供应商请求失败（HTTP ${response.status}）`);
  }
  const raw = await readResponse(response, MAX_RESPONSE_BYTES);
  let data: Record<string, unknown> | undefined;
  try { data = asRecord(JSON.parse(raw.toString('utf8'))); } catch { throw new ImageGenerationError('生图服务返回了无效的 JSON'); }
  const item = Array.isArray(data?.data) ? asRecord(data.data[0]) : undefined;
  const resultUrl = typeof item?.url === 'string' ? URL.parse(item.url) : null;
  let bytes: Buffer;
  if (item?.b64_json !== undefined) {
    bytes = imageBytes(item.b64_json);
  } else if (resultUrl && resultUrl.origin === new URL(baseUrl).origin && !resultUrl.username && !resultUrl.password) {
    const downloaded = await fetch(resultUrl, { signal, redirect: 'error' });
    if (!downloaded.ok) {
      await downloaded.body?.cancel().catch(() => {});
      throw new ImageGenerationError('暂时无法下载生成结果');
    }
    bytes = await readResponse(downloaded, MAX_GENERATED_IMAGE_BYTES);
  } else {
    throw new ImageGenerationError('生图服务未返回可读取的图片');
  }
  const mimeType = rasterImageMime(bytes);
  if (!mimeType) throw new ImageGenerationError('生图服务返回了不支持的图片格式');
  return { bytes, mimeType };
}
