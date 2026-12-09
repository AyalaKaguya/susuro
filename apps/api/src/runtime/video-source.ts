const MAX_VIDEO_BYTES = 64 * 1024 * 1024;

export async function downloadVideo(data: Record<string, unknown>, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: string }> {
  const urlValue = typeof data.url === 'string' ? data.url : typeof data.file === 'string' ? data.file : '';
  const url = new URL(urlValue);
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || !/(^|\.)(qq\.com|qq\.com\.cn|qpic\.cn|gtimg\.cn)$/iu.test(url.hostname)) {
    throw new Error('Unsupported video source');
  }
  const declared = Number(data.file_size ?? 0);
  if (Number.isFinite(declared) && declared > MAX_VIDEO_BYTES) throw new Error('Video exceeds size limit');
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.body) throw new Error('Video unavailable');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > MAX_VIDEO_BYTES) throw new Error('Video exceeds size limit');
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_VIDEO_BYTES) throw new Error('Video exceeds size limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(chunks, size);
  const mimeType = bytes.toString('ascii', 4, 8) === 'ftyp' ? 'video/mp4'
    : bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ? 'video/webm' : '';
  if (!mimeType) throw new Error('Unsupported video format');
  return { bytes, mimeType };
}
