import type { ActivityMetrics, TriggerMode } from '../awareness/types.js';
import type { HumanlikeConfig } from '../config/schema.js';
import { softmaxSample, weightedSample, type SeededRng } from './rng.js';
import type {
  EffortLevel,
  HumanlikeScopeState,
  IntentionCandidate,
  IntentionDecision,
} from './types.js';

const COMPLEX_REQUEST_RE = /(?:代码|报错|bug|怎么写|为什么|如何|帮我|查一下|搜|总结|分析|提醒|定时|文件|图片|语音|http)/iu;

export function pickEffort(params: {
  readonly state: HumanlikeScopeState;
  readonly triggerMode: TriggerMode | 'peek_hot_chat';
  readonly userKey: string;
  readonly text: string;
  readonly hasAttachments: boolean;
  readonly isPrivate: boolean;
  readonly allowSilentSkip: boolean;
  readonly cfg: HumanlikeConfig;
  readonly rng: SeededRng;
}): EffortLevel {
  const { state, triggerMode, userKey, text, hasAttachments, isPrivate, allowSilentSkip, cfg, rng } = params;
  const trimmed = text.trim();
  const isComplex = hasAttachments || isPrivate || trimmed.length > 70 || COMPLEX_REQUEST_RE.test(trimmed);

  // Complex, private, or attachment turns must use main ACP (L3/L4)
  if (isComplex) {
    return trimmed.length > 140 && state.energy > 0.65 ? 'L4' : 'L3';
  }

  if (!cfg.effortBypassEnabled) {
    return 'L3';
  }

  const patience = state.patience[userKey] ?? 0.9;
  const lazy = (1 - state.energy) * 0.65 + (1 - patience) * 0.35;
  const isExplicit = triggerMode === 'explicit';

  if (isExplicit) {
    const weights: Array<{ item: EffortLevel; weight: number }> = [
      { item: 'L0', weight: allowSilentSkip ? 0.05 : 0 },
      { item: 'L1', weight: trimmed.length <= 10 ? 0.22 + 0.25 * lazy : 0.08 },
      { item: 'L2', weight: 0.48 },
      { item: 'L3', weight: 0.30 * (1 - lazy * 0.4) },
      { item: 'L4', weight: 0.02 * state.energy },
    ];
    return weightedSample(weights, rng);
  }

  // Non-explicit (name_mention / follow_up / ambient / peek_hot_chat)
  const weights: Array<{ item: EffortLevel; weight: number }> = [
    { item: 'L0', weight: allowSilentSkip ? 0.18 + 0.35 * lazy + (state.mode === 'sleeping' ? 0.5 : 0) : 0 },
    { item: 'L1', weight: 0.28 + 0.25 * lazy },
    { item: 'L2', weight: 0.38 },
    { item: 'L3', weight: 0.16 * (1 - lazy * 0.5) },
  ];
  return weightedSample(weights, rng);
}

export function arbitrateIntention(params: {
  readonly state: HumanlikeScopeState;
  readonly triggerMode: TriggerMode | 'peek_hot_chat';
  readonly userKey: string;
  readonly text: string;
  readonly affinity: number;
  readonly cfg: HumanlikeConfig;
  readonly now: number;
  readonly rng: SeededRng;
}): IntentionDecision {
  const { state, triggerMode, userKey, affinity, cfg, now, rng } = params;
  const patience = state.patience[userKey] ?? 0.9;
  const candidates: IntentionCandidate[] = [];

  if (triggerMode === 'explicit') {
    candidates.push({
      id: 'direct_reply',
      layer: 'explicit',
      utility: 0.95,
      reason: 'explicit_at_or_reply',
    });
  } else if (triggerMode === 'follow_up') {
    candidates.push({
      id: 'followup_conversation',
      layer: 'commitment',
      utility: 0.72 + 0.15 * state.energy,
      reason: 'post_reply_follow_up',
    });
  } else if (triggerMode === 'name_mention') {
    candidates.push({
      id: 'name_wake_reply',
      layer: 'reactive',
      utility: 0.65 + 0.2 * state.energy,
      reason: 'name_mention',
    });
  } else if (triggerMode === 'peek_hot_chat') {
    candidates.push({
      id: 'peek_hot_chat',
      layer: 'proactive',
      utility: 0.55 + 0.25 * state.socialBattery,
      reason: 'hot_chat_hysteresis',
    });
  } else if (triggerMode === 'ambient') {
    candidates.push({
      id: 'ambient_join',
      layer: 'proactive',
      utility: 0.45 + 0.2 * state.socialBattery,
      reason: 'ambient_topic_or_question',
    });
  }

  if (patience < 0.28 && affinity >= 0.6 && triggerMode !== 'peek_hot_chat') {
    candidates.push({
      id: 'impatient_snap',
      layer: 'reactive',
      utility: 0.5 + (0.28 - patience) * 2.2,
      reason: 'low_patience_familiar_person',
    });
  }

  // Enforce per-person & daily proactive cooldowns for non-explicit triggers
  const personCooldownUntil = state.perPersonCooldownUntil[userKey] ?? 0;
  const filtered = candidates.filter(cand => {
    if (cand.layer === 'proactive') {
      if (state.proactiveCountToday >= cfg.proactiveDailyBudget) return false;
      if (now - state.lastProactiveAt < cfg.proactiveCooldownMs) return false;
      if (state.socialBattery < 0.2) return false;
    }
    if (cand.layer === 'reactive' && now < personCooldownUntil) {
      return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    return { chosen: null, candidates };
  }

  for (const layer of ['explicit', 'commitment', 'reactive', 'proactive'] as const) {
    const pool = filtered.filter(item => item.layer === layer);
    if (pool.length === 0) continue;
    const T = 0.25 + 0.5 * state.arousal;
    const chosen = softmaxSample(
      pool.map(item => ({ item, utility: item.utility })),
      T,
      rng,
    );
    return { chosen, candidates };
  }
  return { chosen: null, candidates };
}

/**
 * Evaluates hot-chat hysteresis trigger: fires once when msgs5m * activeSpeakers5m
 * crosses up past peekHeatEnter, then re-arms only after dropping <= peekHeatExit.
 */
export function checkPeekHysteresis(params: {
  readonly state: HumanlikeScopeState;
  readonly activity: ActivityMetrics;
  readonly cfg: HumanlikeConfig;
  readonly now: number;
}): boolean {
  const { state, activity, cfg, now } = params;
  if (!cfg.proactivePeekEnabled || activity.isFlooding) return false;

  const heat = activity.msgs5m * Math.max(1, activity.activeSpeakers5m);
  if (!state.peekArmed) {
    if (heat <= cfg.peekHeatExit) {
      state.peekArmed = true;
    }
    return false;
  }

  if (heat < cfg.peekHeatEnter) return false;
  if (state.mode === 'sleeping' || state.mode === 'cooldown') return false;
  if (state.energy < 0.25 || state.socialBattery < 0.25) return false;
  if (state.proactiveCountToday >= cfg.proactiveDailyBudget) return false;
  if (now - state.lastProactiveAt < cfg.proactiveCooldownMs) return false;
  if (state.consecutiveBotTurns >= 2) return false;

  state.peekArmed = false;
  return true;
}
