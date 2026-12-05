import type { GatewayModelConfig } from '../config/schema.js';
import { gatewayChatCompletion, type GatewayChatCompletionOptions, type GatewayChatCompletionResult } from '../gateway/client.js';
import { resolveGatewayRoleEndpoint } from '../gateway/models.js';
import type { OpaqueIdMapper } from '../../bridge/opaque-ids.js';
import type { RecentHumanSample, StyleProfile } from './types.js';

export type FastReplyCompletionFn = (
  options: GatewayChatCompletionOptions,
) => Promise<GatewayChatCompletionResult>;

export interface FastReplyRequest {
  readonly scopeId: string;
  readonly botName: string;
  readonly gatewayModels: GatewayModelConfig;
  readonly stateFacts: string;
  readonly style: StyleProfile;
  readonly recentMessages: readonly RecentHumanSample[];
  readonly triggerSpeaker: string;
  readonly triggerText: string;
  readonly allowSilentSkip: boolean;
  readonly fewShotSection?: string;
  readonly persona?: string;
  readonly mapper?: OpaqueIdMapper;
  readonly resolveDisplayName?: (userId: number) => string | undefined;
  readonly completionFn?: FastReplyCompletionFn;
}

const UNSAFE_OR_AI_OUTPUT_RE = /```|作为\s*AI|语言模型|希望能帮到你|综上所述/iu;
const TOOL_OR_COMPLEX_RE = /(?:代码|报错|bug|stack|trace|链接|网址|url|文件|下载|查一下|搜一下|算一下|写个|总结|翻译|提醒我|定时|图片|语音|音频)/iu;

export function isEligibleForFastReply(params: {
  readonly text: string;
  readonly hasAttachments?: boolean;
  readonly isPrivate?: boolean;
}): boolean {
  if (params.hasAttachments || params.isPrivate) return false;
  const clean = params.text.trim();
  if (!clean || clean.length > 60) return false;
  if (TOOL_OR_COMPLEX_RE.test(clean)) return false;
  return true;
}

/**
 * Uses the cheap fast_reply (or decision fallback) gateway model for short casual L2 replies.
 * Returns null on timeout, unavailability, or unsuitable output so caller cleanly falls back to ACP.
 */
export async function runFastReply(req: FastReplyRequest): Promise<string | null> {
  const endpoint = await resolveGatewayRoleEndpoint(req.gatewayModels, 'fast_reply', 'decision');
  if (!endpoint) return null;

  const sanitize = (raw: string): string => (
    req.mapper
      ? req.mapper.sanitizeText(raw, req.resolveDisplayName)
      : raw.replace(/\b[1-9]\d{4,14}\b/gu, '成员')
  );

  const recentLines = req.recentMessages.slice(-6).map(msg => {
    req.mapper?.registerSensitiveUserIds([msg.userId]);
    const ref = req.mapper ? req.mapper.toUserRef(msg.userId) : '群友';
    const rawName = req.resolveDisplayName?.(msg.userId) ?? msg.displayName;
    const speaker = rawName ? `${rawName}(${ref})` : ref;
    return `${speaker}: ${sanitize(msg.text)}`;
  });

  const systemParts = [
    `你是QQ群里的「${req.botName}」，不是客服助手。补全「${req.botName}」的下一句回复。`,
    req.persona ? `群人设：${sanitize(req.persona)}` : undefined,
    `当前状态：\n${sanitize(req.stateFacts)}`,
    req.fewShotSection ? `群友平时说话画风：\n${sanitize(req.fewShotSection)}` : undefined,
    '要求：只输出一句自然口语短句（20字以内），不要Markdown、不要列表、不要解释；如果不想回或没必要插话，只输出 NO_REPLY。',
  ].filter(Boolean);

  const userLines = [
    ...recentLines,
    `${sanitize(req.triggerSpeaker)}: ${sanitize(req.triggerText)}`,
    `${req.botName}:`,
  ];

  try {
    const complete = req.completionFn ?? gatewayChatCompletion;
    const res = await complete({
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      model: endpoint.model,
      systemPrompt: systemParts.join('\n\n'),
      userPrompt: userLines.join('\n'),
      temperature: 0.85,
      timeoutMs: 8000,
    });
    const text = res.content.trim().replace(/^["'「]|["'」]$/gu, '').trim();
    if (!text) return null;
    if (text.toUpperCase() === 'NO_REPLY') {
      return req.allowSilentSkip ? 'NO_REPLY' : null;
    }
    if (text.length > 50 || UNSAFE_OR_AI_OUTPUT_RE.test(text)) {
      return null;
    }
    return text;
  } catch {
    return null;
  }
}
