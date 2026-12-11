import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ImageGenerationError,
  MAX_GENERATED_IMAGE_BYTES,
  rasterImageMime,
  type ImageReferencePriority,
  type WorkspaceRasterImage,
} from './images.js';

/** Compatibility limit for providers with no verified multi-image capability. */
export const MAX_DIRECT_EDIT_IMAGES = 4;
export const MAX_REFERENCE_IMAGES = 16;
const MAX_REFS_PER_COLLAGE = 4;
const COLLAGE_CELL_MIN = 768;
const COLLAGE_CELL_MAX = 1536;
const COLLAGE_LABEL_HEIGHT = 46;
const COLLAGE_PIXEL_LIMIT = 2_700_000;
const COLLAGE_CACHE_SIZE = 12;
const FFMPEG_TIMEOUT_MS = 10_000;

export interface NamedRasterReference {
  readonly image: WorkspaceRasterImage;
  readonly label?: string;
  readonly personaNote?: string;
  readonly priority?: ImageReferencePriority;
}

interface CollageLayout {
  readonly cellSize: number;
  readonly referenceNumbers: readonly number[];
}

export function defaultDirectEditImages(model: string): number {
  return /^gpt-image-2(?:$|-|\.)/u.test(model) ? MAX_REFERENCE_IMAGES : MAX_DIRECT_EDIT_IMAGES;
}

export function maxReferenceImagesForSlots(slots: number, hasEditBase: boolean): number {
  return hasEditBase
    ? 1 + Math.min(MAX_REFERENCE_IMAGES, (slots - 1) * MAX_REFS_PER_COLLAGE)
    : Math.min(MAX_REFERENCE_IMAGES, slots * MAX_REFS_PER_COLLAGE);
}

function collageLayout(referenceNumbers: readonly number[]): CollageLayout {
  // Budget the decoded RGB pixels so even textured boards fit the PNG byte limit.
  const cells = referenceNumbers.length === 2 ? 2 : 4;
  const cellSize = Math.floor(Math.sqrt(COLLAGE_PIXEL_LIMIT / cells) / 16) * 16;
  return { cellSize, referenceNumbers };
}

export type CollageCompositor = (
  images: readonly WorkspaceRasterImage[],
  signal?: AbortSignal,
  layout?: CollageLayout,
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
  primaryReferences: readonly number[] = [],
): number[][] {
  if (!Number.isInteger(total) || total <= 0) return [];
  if (!Number.isInteger(maxSlots) || maxSlots <= 0) {
    throw new ImageGenerationError('无效的参考图槽位上限');
  }
  if (total <= maxSlots) {
    return Array.from({ length: total }, (_, idx) => [idx + 1]);
  }
  if (total > maxSlots * MAX_REFS_PER_COLLAGE) throw new ImageGenerationError('参考图过多，请分图绘制');
  // Each independent slot consumes one place instead of four. Keep as many
  // priority references separate as the remaining slots can accommodate.
  const maxIndependent = Math.floor((maxSlots * MAX_REFS_PER_COLLAGE - total) / (MAX_REFS_PER_COLLAGE - 1));
  const independent = [...new Set(primaryReferences.filter(ref => Number.isInteger(ref) && ref >= 1 && ref <= total))]
    .slice(0, maxIndependent);
  const rest = Array.from({ length: total }, (_, idx) => idx + 1).filter(ref => !independent.includes(ref));
  const remainingSlots = maxSlots - independent.length;
  const base = Math.floor(rest.length / remainingSlots);
  const rem = rest.length % remainingSlots;
  const slots = independent.map(ref => [ref]);
  let cursor = 0;
  for (let i = 0; i < remainingSlots; i += 1) {
    const count = base + (i >= remainingSlots - rem ? 1 : 0);
    slots.push(rest.slice(cursor, cursor + count));
    cursor += count;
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
    const items = slot.map(idx => `R${idx} ${formatRefToken(idx, labels)}`).join('、');
    const layout = slot.length === 2
      ? `左右拼图（从左到右依次为 ${items}）`
      : `2×2拼图（按左到右、上到下依次为 ${items}）`;
    return `第${pos}张输入图=${layout}`;
  });
  return `【参考图合并映射】共提供 ${totalRefs} 份参考，已合并为 ${slots.length} 张输入图：${slotDescriptions.join('；')}。格角的 R 数字对应参考编号。分别保留每位角色的面孔、发型、服饰和配饰，成图忽略编号和留白。`;
}

function buildDirectReferencePromptNote(refs: readonly NamedRasterReference[]): string | undefined {
  if (refs.length < 2) return undefined;
  const labels = refs.map(ref => ref.label);
  const descriptions = refs.map((ref, index) =>
    `第${index + 1}张输入图=${formatRefToken(index + 1, labels)}${ref.priority === 'primary' ? '（优先保留细节）' : ''}`);
  return `【参考图映射】${descriptions.join('；')}。人物参考用于分别保留角色外观、发型、服饰和配饰。`;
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
  layout?: CollageLayout,
): Promise<WorkspaceRasterImage> {
  const failureMessage = '无法合并高清参考图，请减少单张成图的参考数量或稍后重试';
  const { cellSize, referenceNumbers } = layout ?? collageLayout(images.map((_, index) => index + 1));
  const contentHeight = cellSize - COLLAGE_LABEL_HEIGHT;
  if (images.length < 2 || images.length > MAX_REFS_PER_COLLAGE
      || !Number.isInteger(cellSize) || contentHeight < COLLAGE_CELL_MIN || cellSize > COLLAGE_CELL_MAX
      || (images.length === 2 ? 2 : 4) * cellSize * cellSize > COLLAGE_PIXEL_LIMIT
      || referenceNumbers.length !== images.length
      || referenceNumbers.some(index => !Number.isInteger(index) || index < 1 || index > MAX_REFERENCE_IMAGES + 1)) {
    throw new ImageGenerationError(failureMessage);
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-collage-'));
  try {
    const inputArgs: string[] = ['-v', 'error', '-max_alloc', '67108864'];
    const filterParts: string[] = [];
    for (let i = 0; i < images.length; i += 1) {
      const img = images[i]!;
      const filePath = path.join(dir, `in-${i}.${mimeToExt(img.mimeType)}`);
      await writeFile(filePath, img.bytes, { mode: 0o600, signal });
      inputArgs.push('-max_pixels', '16000000', '-threads', '1', '-i', filePath);
      filterParts.push(
        `[${i}:v]format=rgba,scale=w='min(iw,${cellSize})':h='min(ih,${contentHeight})':force_original_aspect_ratio=decrease:flags=lanczos[ref${i}]`,
        `color=c=white:s=${cellSize}x${cellSize}:r=1[bg${i}]`,
        `[bg${i}][ref${i}]overlay=x=(W-w)/2:y=${COLLAGE_LABEL_HEIGHT}+(H-${COLLAGE_LABEL_HEIGHT}-h)/2:format=rgb:shortest=1,`
          + `format=rgb24,drawbox=x=0:y=0:w=iw:h=ih:color=0x9eacb9:t=2,`
          + `drawbox=x=8:y=7:w=71:h=32:color=0x193040:t=fill,`
          + `drawtext=text=R${referenceNumbers[i]}:x=15:y=8:fontsize=27:fontcolor=white[v${i}]`,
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
      '-filter_complex_threads',
      '1',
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
      '-threads',
      '1',
      'pipe:1',
    ];
    return await runFfmpegToPng(args, undefined, signal, failureMessage);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export class ReferenceCollageCache {
  private readonly entries = new Map<string, WorkspaceRasterImage>();

  async compose(
    scopeId: string,
    images: readonly WorkspaceRasterImage[],
    signal?: AbortSignal,
    layout?: CollageLayout,
  ): Promise<WorkspaceRasterImage> {
    signal?.throwIfAborted();
    const hash = createHash('sha256').update(JSON.stringify([scopeId, layout]));
    for (const image of images) {
      hash.update(JSON.stringify([image.mimeType, image.bytes.length])).update(image.bytes);
    }
    const key = hash.digest('hex');
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return { ...cached, bytes: Buffer.from(cached.bytes) };
    }
    const image = await composeCollageWithFfmpeg(images, signal, layout);
    signal?.throwIfAborted();
    this.entries.set(key, { ...image, bytes: Buffer.from(image.bytes) });
    if (this.entries.size > COLLAGE_CACHE_SIZE) this.entries.delete(this.entries.keys().next().value!);
    return image;
  }

  clear(): void {
    this.entries.clear();
  }
}

export async function packReferenceImages(
  refs: readonly NamedRasterReference[],
  options?: {
    readonly maxSlots?: number;
    readonly hasEditBase?: boolean;
    readonly signal?: AbortSignal;
    readonly compose?: CollageCompositor;
  },
): Promise<PackedReferenceImages> {
  const hasEditBase = options?.hasEditBase ?? false;
  if (refs.length > MAX_REFERENCE_IMAGES + Number(hasEditBase)) {
    throw new ImageGenerationError(`参考图最多支持 ${MAX_REFERENCE_IMAGES} 张`);
  }
  const maxSlots = options?.maxSlots ?? MAX_DIRECT_EDIT_IMAGES;
  const primaryReferences = refs.flatMap((ref, index) => (index === 0 && hasEditBase) || ref.priority === 'primary' ? [index + 1] : []);
  const slots = planReferenceImageSlots(refs.length, maxSlots, primaryReferences);
  if (hasEditBase && slots.length && slots[0]!.length !== 1) {
    throw new ImageGenerationError('参考图过多，无法独立保留编辑底图');
  }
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
      const mergedImage = await compose(group, options?.signal, collageLayout(slot));
      packedImages.push(mergedImage);
    }
  }
  const merged = slots.some(slot => slot.length > 1);
  const promptNote = buildMergedReferencePromptNote(slots, refs.map(ref => ref.label)) ?? buildDirectReferencePromptNote(refs);
  return {
    images: packedImages,
    slots,
    merged,
    ...(promptNote ? { promptNote } : {}),
  };
}
