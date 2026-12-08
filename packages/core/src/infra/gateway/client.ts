import type { GatewayReasoningEffort } from '../config/schema.js';

export class GatewayHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'GatewayHttpError';
    this.status = status;
  }
}

export interface GatewayProviderProbeResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly latencyMs: number;
  readonly models: readonly string[];
  readonly error?: string;
}

export interface GatewayTokenUsage {
  readonly promptTokens?: number;
  readonly cachedPromptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
}

export interface GatewayEmbeddingUsageEvent {
  readonly ts: number;
  readonly model: string;
  readonly promptTokens: number;
  readonly totalTokens: number;
  readonly durationMs: number;
}

export type GatewayEmbeddingUsageListener = (event: GatewayEmbeddingUsageEvent) => void;

let embeddingUsageListener: GatewayEmbeddingUsageListener | undefined;

export function setGatewayEmbeddingUsageListener(
  listener: GatewayEmbeddingUsageListener | undefined,
): void {
  embeddingUsageListener = listener;
}

export interface GatewayChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface GatewayChatCompletionOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly messages?: readonly GatewayChatMessage[];
  readonly promptCacheKey?: string;
  readonly temperature?: number;
  readonly reasoningEffort?: GatewayReasoningEffort;
  readonly jsonMode?: boolean;
  readonly timeoutMs?: number;
}

export interface GatewayChatCompletionResult {
  readonly content: string;
  readonly rawBody: string;
  readonly usage?: GatewayTokenUsage;
  readonly durationMs: number;
}

export interface GatewayEmbeddingsOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly inputs: readonly string[];
  readonly timeoutMs?: number;
}

export interface GatewayEmbeddingsResult {
  readonly vectors: number[][];
  readonly usage?: GatewayTokenUsage;
  readonly durationMs: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sanitizeErrorMessage(err: unknown, apiKey?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (!apiKey) return raw.slice(0, 400);
  return raw.split(apiKey).join('***').slice(0, 400);
}

/**
 * Safely appends an OpenAI-Compatible API suffix without clobbering custom base paths.
 */
export function normalizeOpenAiUrl(baseUrl: string, suffix: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  const cleanSuffix = suffix.replace(/^\/+/u, '');
  const parsed = URL.parse(trimmed);
  if (!parsed) {
    throw new Error('Invalid OpenAI base URL');
  }
  const pathname = parsed.pathname.replace(/\/+$/u, '');
  if (!pathname) {
    return `${trimmed}/v1/${cleanSuffix}`;
  }
  if (pathname.endsWith(`/${cleanSuffix}`)) {
    return trimmed;
  }
  return `${trimmed}/${cleanSuffix}`;
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (apiKey?.trim()) {
    headers.authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

function parseNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function parseUsage(rawUsage: unknown): GatewayTokenUsage | undefined {
  const usage = asRecord(rawUsage);
  if (!usage) return undefined;
  const promptTokens = parseNonNegInt(usage.prompt_tokens);
  const promptDetails = asRecord(usage.prompt_tokens_details);
  const cachedPromptTokens =
    parseNonNegInt(promptDetails?.cached_tokens)
    ?? parseNonNegInt(usage.prompt_cache_hit_tokens)
    ?? parseNonNegInt(usage.cache_read_input_tokens);
  const completionTokens = parseNonNegInt(usage.completion_tokens);
  const totalTokens = parseNonNegInt(usage.total_tokens);
  if (
    promptTokens === undefined
    && cachedPromptTokens === undefined
    && completionTokens === undefined
    && totalTokens === undefined
  ) {
    return undefined;
  }
  return {
    promptTokens,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    completionTokens,
    totalTokens,
  };
}

function extractChatContent(payload: unknown): string {
  const root = asRecord(payload);
  const choices = Array.isArray(root?.choices) ? root.choices : undefined;
  const first = asRecord(choices?.[0]);
  const message = asRecord(first?.message);
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        const rec = asRecord(part);
        return typeof rec?.text === 'string' ? rec.text : '';
      })
      .join('');
  }
  if (typeof first?.text === 'string') return first.text;
  throw new Error('Provider response is missing choices[0].message.content');
}

export async function probeGatewayProvider(
  endpoint: { readonly providerId: string; readonly baseUrl: string; readonly apiKey?: string },
  timeoutMs = 10_000,
): Promise<GatewayProviderProbeResult> {
  const start = Date.now();
  try {
    const url = normalizeOpenAiUrl(endpoint.baseUrl, 'models');
    const response = await fetch(url, {
      method: 'GET',
      headers: buildAuthHeaders(endpoint.apiKey),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - start;
    const text = await response.text();
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errJson = asRecord(JSON.parse(text));
        const errMsg = asRecord(errJson?.error)?.message ?? errJson?.message;
        if (typeof errMsg === 'string' && errMsg.trim()) {
          detail = `HTTP ${response.status}: ${errMsg.trim()}`;
        }
      } catch {
        // ignore non-JSON error bodies
      }
      return {
        ok: false,
        providerId: endpoint.providerId,
        latencyMs,
        models: [],
        error: sanitizeErrorMessage(detail, endpoint.apiKey),
      };
    }

    const parsed = asRecord(JSON.parse(text));
    const list = Array.isArray(parsed?.data) ? parsed.data : [];
    const models = [...new Set(
      list
        .map(item => asRecord(item)?.id)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map(id => id.trim()),
    )]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 200);

    return {
      ok: true,
      providerId: endpoint.providerId,
      latencyMs,
      models,
    };
  } catch (error) {
    return {
      ok: false,
      providerId: endpoint.providerId,
      latencyMs: Date.now() - start,
      models: [],
      error: sanitizeErrorMessage(error, endpoint.apiKey),
    };
  }
}

async function postChatCompletion(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; rawBody: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawBody = await response.text();
  return { ok: response.ok, status: response.status, rawBody };
}

export async function gatewayChatCompletion(
  options: GatewayChatCompletionOptions,
): Promise<GatewayChatCompletionResult> {
  const url = normalizeOpenAiUrl(options.baseUrl, 'chat/completions');
  const headers = buildAuthHeaders(options.apiKey);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const start = Date.now();

  const messages = options.messages && options.messages.length > 0
    ? options.messages
    : [
        { role: 'system' as const, content: options.systemPrompt },
        { role: 'user' as const, content: options.userPrompt },
      ];

  const basePayload: Record<string, unknown> = {
    model: options.model,
    messages: messages.map(message => ({
      ...message,
      // With the Unicode flag this matches only unpaired surrogates, which strict JSON parsers reject.
      content: message.content.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'),
    })),
    ...(options.reasoningEffort
      ? { reasoning_effort: options.reasoningEffort }
      : { temperature: options.temperature ?? 0.2 }),
  };

  let attemptPayload: Record<string, unknown> = {
    ...basePayload,
    ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    ...(options.promptCacheKey ? { prompt_cache_key: options.promptCacheKey } : {}),
  };

  let result = await postChatCompletion(url, headers, attemptPayload, timeoutMs);

  // Some OpenAI-Compatible relays reject response_format or prompt_cache_key with 400/422; retry once cleanly without them.
  if (!result.ok && (options.jsonMode || options.promptCacheKey) && (result.status === 400 || result.status === 422)) {
    attemptPayload = basePayload;
    result = await postChatCompletion(url, headers, attemptPayload, timeoutMs);
  }

  const durationMs = Date.now() - start;
  if (!result.ok) {
    throw new GatewayHttpError(
      result.status,
      `Chat completion failed (HTTP ${result.status}): ${sanitizeErrorMessage(result.rawBody, options.apiKey)}`,
    );
  }

  const parsed = JSON.parse(result.rawBody) as unknown;
  const root = asRecord(parsed);
  return {
    content: extractChatContent(parsed),
    rawBody: result.rawBody,
    usage: parseUsage(root?.usage),
    durationMs,
  };
}

export async function gatewayCreateEmbeddings(
  options: GatewayEmbeddingsOptions,
): Promise<GatewayEmbeddingsResult> {
  if (options.inputs.length === 0) {
    return { vectors: [], durationMs: 0 };
  }
  const url = normalizeOpenAiUrl(options.baseUrl, 'embeddings');
  const headers = buildAuthHeaders(options.apiKey);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const start = Date.now();

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: options.model,
      input: [...options.inputs],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawBody = await response.text();
  const durationMs = Date.now() - start;

  if (!response.ok) {
    throw new GatewayHttpError(
      response.status,
      `Embeddings failed (HTTP ${response.status}): ${sanitizeErrorMessage(rawBody, options.apiKey)}`,
    );
  }

  const parsed = asRecord(JSON.parse(rawBody));
  const data = Array.isArray(parsed?.data) ? parsed.data : [];
  const indexed = data
    .map((entry, idx) => {
      const rec = asRecord(entry);
      const index = typeof rec?.index === 'number' ? rec.index : idx;
      const embedding = Array.isArray(rec?.embedding)
        ? rec.embedding.map(v => Number(v))
        : undefined;
      return { index, embedding };
    })
    .filter((item): item is { index: number; embedding: number[] } => Array.isArray(item.embedding))
    .sort((a, b) => a.index - b.index);

  if (indexed.length !== options.inputs.length) {
    throw new Error(`Expected ${options.inputs.length} embeddings, received ${indexed.length}`);
  }

  const usage = parseUsage(parsed?.usage);
  if (usage && embeddingUsageListener) {
    const promptTokens = typeof usage.promptTokens === 'number' && Number.isFinite(usage.promptTokens)
      ? Math.max(0, Math.trunc(usage.promptTokens))
      : 0;
    const totalTokens = typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? Math.max(0, Math.trunc(usage.totalTokens))
      : promptTokens;
    if (totalTokens > 0 || promptTokens > 0) {
      try {
        embeddingUsageListener({
          ts: Date.now(),
          model: options.model,
          promptTokens,
          totalTokens: totalTokens || promptTokens,
          durationMs,
        });
      } catch {
        // Usage telemetry must never disrupt embedding generation.
      }
    }
  }

  return {
    vectors: indexed.map(item => item.embedding),
    usage,
    durationMs,
  };
}
