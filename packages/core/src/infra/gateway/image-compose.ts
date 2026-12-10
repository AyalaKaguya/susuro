import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ImageGenerationError,
  MAX_GENERATED_IMAGE_BYTES,
  rasterImageMime,
  type WorkspaceRasterImage,
} from './images.js';

export const MAX_DIRECT_EDIT_IMAGES = 4;
export const MAX_REFERENCE_IMAGES = 16;
const COLLAGE_CELL_SIZE = 512;
const FFMPEG_TIMEOUT_MS = 10_000;

export interface NamedRasterReference {
  readonly image: WorkspaceRasterImage;
  readonly label?: string;
  readonly personaNote?: string;
}

export type CollageCompositor = (
  images: readonly WorkspaceRasterImage[],
  signal?: AbortSignal,
) => Promise<WorkspaceRasterImage>;

export interface PackedReferenceImages {
  readonly images: readonly WorkspaceRasterImage[];
  readonly slots: readonly (readonly number[])[];
  readonly merged: boolean;
  readonly promptNote?: string;
}

export function isGifBuffer(bytes: Buffer): boolean {
  if (bytes.byteLength < 6) return false;
  const header = bytes.subarray(0, 6).toString('ascii');
  return header === 'GIF87a' || header === 'GIF89a';
}

export function planReferenceImageSlots(
  total: number,
  maxSlots = MAX_DIRECT_EDIT_IMAGES,
): number[][] {
  if (!Number.isInteger(total) || total <= 0) return [];
  if (!Number.isInteger(maxSlots) || maxSlots <= 0) {
    throw new ImageGenerationError('无效的参考图槽位上限');
  }
  if (total <= maxSlots) {
    return Array.from({ length: total }, (_, idx) => [idx + 1]);
  }
  const base = Math.floor(total / maxSlots);
  const rem = total % maxSlots;
  const slots: number[][] = [];
  let cursor = 1;
  for (let i = 0; i < maxSlots; i += 1) {
    const count = base + (i >= maxSlots - rem ? 1 : 0);
    const slot: number[] = [];
    for (let j = 0; j < count; j += 1) {
      slot.push(cursor++);
    }
    slots.push(slot);
  }
  return slots;
}

function formatRefToken(index: number, labels?: readonly (string | undefined)[]): string {
  const rawLabel = labels?.[index - 1]?.trim();
  if (!rawLabel) return `参考${index}`;
  const compact = rawLabel.replace(/\s+/gu, ' ').slice(0, 28);
  return `参考${index}(${compact})`;
}

export function buildMergedReferencePromptNote(
  slots: readonly (readonly number[])[],
  labels?: readonly (string | undefined)[],
): string | undefined {
  if (!slots.some(slot => slot.length > 1)) return undefined;
  const totalRefs = slots.reduce((sum, slot) => sum + slot.length, 0);
  const slotDescriptions = slots.map((slot, slotIdx) => {
    const pos = slotIdx + 1;
    if (slot.length === 1) {
      return `第${pos}张输入图=${formatRefToken(slot[0]!, labels)}`;
    }
    const items = slot.map(idx => formatRefToken(idx, labels)).join('、');
    const layout = slot.length === 2
      ? `左右拼图（从左到右依次为 ${items}）`
      : `2×2拼图（按左到右、上到下依次为 ${items}）`;
    return `第${pos}张输入图=${layout}`;
  });
  return `【参考图合并映射】共提供 ${totalRefs} 份参考，已合并为 ${slots.length} 张输入图：${slotDescriptions.join('；')}。请分别参考各格对应人物/元素的外貌与服饰细节，并忽略拼接留白边框。`;
}

async function runFfmpegToPng(
  args: readonly string[],
  stdinBytes: Buffer | undefined,
  signal?: AbortSignal,
  failureMessage = '图片处理失败',
): Promise<WorkspaceRasterImage> {
  if (signal?.aborted) {
    throw new ImageGenerationError(failureMessage);
  }
  return await new Promise<WorkspaceRasterImage>((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const finishError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ImageGenerationError(failureMessage));
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      finishError();
    };

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finishError();
    }, FFMPEG_TIMEOUT_MS);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_GENERATED_IMAGE_BYTES) {
        try { child.kill('SIGKILL'); } catch {}
        finishError();
        return;
      }
      stdoutChunks.push(chunk);
    });

    // Drain stderr without echoing raw diagnostics into errors.
    child.stderr.on('data', () => {});

    child.on('error', () => {
      finishError();
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when ffmpeg exits early; close handler will reject cleanly.
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new ImageGenerationError(failureMessage));
        return;
      }
      const out = Buffer.concat(stdoutChunks, stdoutBytes);
      if (!out.byteLength || out.byteLength > MAX_GENERATED_IMAGE_BYTES || rasterImageMime(out) !== 'image/png') {
        reject(new ImageGenerationError(failureMessage));
        return;
      }
      resolve({ bytes: out, mimeType: 'image/png' });
    });

    if (stdinBytes) {
      child.stdin.end(stdinBytes);
    } else {
      child.stdin.end();
    }
  });
}

export async function convertGifFirstFrameToPng(
  bytes: Buffer,
  signal?: AbortSignal,
): Promise<WorkspaceRasterImage> {
  if (!isGifBuffer(bytes) || !bytes.byteLength || bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
    throw new ImageGenerationError('无法转换 GIF 参考图，请改用静态 PNG、JPEG 或 WebP 图片');
  }
  return runFfmpegToPng(
    ['-v', 'error', '-f', 'gif', '-i', 'pipe:0', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
    bytes,
    signal,
    '无法转换 GIF 参考图，请改用静态 PNG、JPEG 或 WebP 图片',
  );
}

function mimeToExt(mimeType: WorkspaceRasterImage['mimeType']): string {
  return mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1]!;
}

export async function composeCollageWithFfmpeg(
  images: readonly WorkspaceRasterImage[],
  signal?: AbortSignal,
): Promise<WorkspaceRasterImage> {
  const failureMessage = '无法合并多张参考图，请减少参考图数量至 4 张以内或稍后重试';
  if (images.length < 2 || images.length > 4) {
    throw new ImageGenerationError(failureMessage);
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-collage-'));
  try {
    const inputArgs: string[] = ['-v', 'error'];
    const filterParts: string[] = [];
    for (let i = 0; i < images.length; i += 1) {
      const img = images[i]!;
      const filePath = path.join(dir, `in-${i}.${mimeToExt(img.mimeType)}`);
      await writeFile(filePath, img.bytes, { mode: 0o600, signal });
      inputArgs.push('-i', filePath);
      filterParts.push(
        `[${i}:v]format=rgba,scale=${COLLAGE_CELL_SIZE}:${COLLAGE_CELL_SIZE}:force_original_aspect_ratio=decrease,pad=${COLLAGE_CELL_SIZE}:${COLLAGE_CELL_SIZE}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1[v${i}]`,
      );
    }

    let layoutFilter: string;
    if (images.length === 2) {
      layoutFilter = '[v0][v1]hstack=inputs=2[out]';
    } else if (images.length === 3) {
      layoutFilter = '[v0][v1][v2]xstack=inputs=3:layout=0_0|w0_0|0_h0:fill=white[out]';
    } else {
      layoutFilter = '[v0][v1][v2][v3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0:fill=white[out]';
    }

    const args = [
      ...inputArgs,
      '-filter_complex',
      `${filterParts.join(';')};${layoutFilter}`,
      '-map',
      '[out]',
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-vcodec',
      'png',
      'pipe:1',
    ];
    return await runFfmpegToPng(args, undefined, signal, failureMessage);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function packReferenceImages(
  refs: readonly NamedRasterReference[],
  options?: {
    readonly maxSlots?: number;
    readonly signal?: AbortSignal;
    readonly compose?: CollageCompositor;
  },
): Promise<PackedReferenceImages> {
  if (refs.length > MAX_REFERENCE_IMAGES) {
    throw new ImageGenerationError(`参考图最多支持 ${MAX_REFERENCE_IMAGES} 张`);
  }
  const maxSlots = options?.maxSlots ?? MAX_DIRECT_EDIT_IMAGES;
  const slots = planReferenceImageSlots(refs.length, maxSlots);
  if (slots.length === 0) {
    return { images: [], slots: [], merged: false };
  }
  const compose = options?.compose ?? composeCollageWithFfmpeg;
  const packedImages: WorkspaceRasterImage[] = [];
  for (const slot of slots) {
    if (slot.length === 1) {
      packedImages.push(refs[slot[0]! - 1]!.image);
    } else {
      const group = slot.map(idx => refs[idx - 1]!.image);
      const mergedImage = await compose(group, options?.signal);
      packedImages.push(mergedImage);
    }
  }
  const merged = slots.some(slot => slot.length > 1);
  const promptNote = buildMergedReferencePromptNote(
    slots,
    refs.map(ref => ref.label),
  );
  return {
    images: packedImages,
    slots,
    merged,
    ...(promptNote ? { promptNote } : {}),
  };
}
