import type { AwarenessEngine } from '../awareness/engine.js';
import type { ActivityMetrics } from '../awareness/types.js';
import type { GatewayModelConfig, HumanlikeConfig } from '../config/schema.js';
import type { OpaqueIdMapper } from '../../bridge/opaque-ids.js';
import { HumanlikeDecisionLogger } from './decision-log.js';
import { isEligibleForFastReply, runFastReply, type FastReplyCompletionFn } from './fast-reply.js';
import { buildDynamicFewShotSection } from './few-shot.js';
import { arbitrateIntention, checkPeekHysteresis, pickEffort } from './intention-engine.js';
import { postprocessReplyText, RecentUtteranceGuard } from './postprocess.js';
import { createSeededRng, jitteredDelayMs } from './rng.js';
import { HumanlikeStateEngine, STYLE_PROFILES } from './state-engine.js';
import type {
  HumanlikeMemoryHooks,
  HumanlikePlanInput,
  HumanlikeTurnPlan,
  RecentHumanSample,
  StyleClusterId,
  StyleProfile,
} from './types.js';

export interface HumanlikeEngineOptions {
  readonly stateDir?: string;
  readonly auditDir?: string;
  readonly awareness?: AwarenessEngine;
  readonly completionFn?: FastReplyCompletionFn;
}

const DEFAULT_FALLBACK_AFFINITY = 0.55;

export class HumanlikeEngine {
  readonly states: HumanlikeStateEngine;
  readonly utteranceGuard = new RecentUtteranceGuard();
  readonly logger: HumanlikeDecisionLogger;
  private awareness?: AwarenessEngine;
  private memoryHooks?: HumanlikeMemoryHooks;
  private completionFn?: FastReplyCompletionFn;
  private turnSeq = 0;

  constructor(options: HumanlikeEngineOptions = {}) {
    this.states = new HumanlikeStateEngine(options.stateDir);
    this.logger = new HumanlikeDecisionLogger(options.auditDir);
    this.awareness = options.awareness;
    this.completionFn = options.completionFn;
  }

  setAwareness(awareness?: AwarenessEngine): void {
    this.awareness = awareness;
  }

  setMemoryHooks(hooks?: HumanlikeMemoryHooks): void {
    this.memoryHooks = hooks;
  }

  setCompletionFn(fn?: FastReplyCompletionFn): void {
    this.completionFn = fn;
  }

  async recordInboundMessage(scopeId: string, userId: number, text: string, now: number, timezoneOffsetHours = 8): Promise<void> {
    await this.states.hydrate(scopeId);
    const userKey = String(userId);
    this.states.recordInbound(scopeId, userKey, text, now, timezoneOffsetHours);
  }

  async evaluateProactivePeek(params: {
    readonly scopeId: string;
    readonly activity: ActivityMetrics;
    readonly cfg: HumanlikeConfig;
    readonly now?: number;
  }): Promise<boolean> {
    if (!params.cfg.enabled || !params.cfg.proactivePeekEnabled) return false;
    const now = params.now ?? Date.now();
    await this.states.hydrate(params.scopeId);
    const state = this.states.getOrInit(params.scopeId, now, params.cfg.timezoneOffsetHours);
    return checkPeekHysteresis({
      state,
      activity: params.activity,
      cfg: params.cfg,
      now,
    });
  }

  async planTurn(input: HumanlikePlanInput): Promise<HumanlikeTurnPlan> {
    const now = input.now ?? Date.now();
    const cfg = input.config;
    const userKey = String(input.inbound.userId);
    const seed = `${input.scopeId}:${input.inbound.messageId ?? now}:${++this.turnSeq}`;
    const rng = createSeededRng(seed);

    await this.states.hydrate(input.scopeId);

    let affinity = DEFAULT_FALLBACK_AFFINITY;
    if (this.memoryHooks?.getPersonAffinity) {
      try {
        affinity = await this.memoryHooks.getPersonAffinity(input.scopeId, input.inbound.userId);
      } catch {
        affinity = DEFAULT_FALLBACK_AFFINITY;
      }
    }
    const allowSarcastic = affinity >= 0.6;
    const state = this.states.evolve(input.scopeId, now, cfg, seed, allowSarcastic);
    const style = STYLE_PROFILES[state.styleCluster];
    const isPrivate = input.scopeId.startsWith('private:');
    const rawText = input.inbound.directText || input.inbound.text;

    const intention = arbitrateIntention({
      state,
      triggerMode: input.triggerMode,
      userKey,
      text: rawText,
      affinity,
      cfg,
      now,
      rng,
    });

    let effort = pickEffort({
      state,
      triggerMode: input.triggerMode,
      userKey,
      text: rawText,
      hasAttachments: Boolean(input.hasAttachments),
      isPrivate,
      allowSilentSkip: Boolean(input.allowSilentSkip),
      cfg,
      rng,
    });

    if (!intention.chosen && input.allowSilentSkip) {
      effort = 'L0';
    }

    let l1Candidate: string | undefined;
    if (effort === 'L1') {
      let slang: readonly string[] = [];
      if (this.memoryHooks?.getGroupSlang) {
        try {
          slang = await this.memoryHooks.getGroupSlang(input.scopeId);
        } catch {
          slang = [];
        }
      }
      const pool = [...cfg.l1Phrases, ...slang.slice(0, 8)];
      l1Candidate = this.utteranceGuard.pickLeastRepeated(input.scopeId, pool, rng);
      if (!l1Candidate) effort = 'L2';
    }

    let fewShotSection: string | undefined;
    if (cfg.fewShotEnabled && effort !== 'L0' && effort !== 'L1' && !isPrivate) {
      const samples = this.awareness?.getRecentHumanMessages?.(input.scopeId, 80) ?? [];
      fewShotSection = buildDynamicFewShotSection({
        samples,
        count: cfg.fewShotCount,
        style,
        rng,
        mapper: input.mapper,
        resolveDisplayName: uid => this.awareness?.roster.getDisplayLabel(input.scopeId, uid, input.mapper?.toUserRef(uid)),
      });
    }

    const delayMs = jitteredDelayMs(cfg.typingBasePauseMs, cfg.typingJitterRatio, rng, 500);
    const canUseFastReply = effort === 'L2'
      && cfg.l2FastModelEnabled
      && isEligibleForFastReply({
        text: rawText,
        hasAttachments: input.hasAttachments,
        isPrivate,
      });

    return {
      seed,
      triggerMode: input.triggerMode,
      effort,
      style,
      mode: state.mode,
      intention,
      stateFacts: this.states.formatStateFacts(state, userKey),
      fewShotSection,
      l1Candidate,
      delayMs,
      canUseFastReply,
    };
  }

  async tryFastReply(params: {
    readonly scopeId: string;
    readonly plan: HumanlikeTurnPlan;
    readonly cfg: HumanlikeConfig;
    readonly gatewayModels: GatewayModelConfig;
    readonly triggerSpeaker: string;
    readonly triggerText: string;
    readonly allowSilentSkip: boolean;
    readonly persona?: string;
    readonly mapper?: OpaqueIdMapper;
  }): Promise<string | null> {
    if (!params.plan.canUseFastReply) return null;
    const recentSamples: readonly RecentHumanSample[] = this.awareness?.getRecentHumanMessages?.(params.scopeId, 12) ?? [];
    return runFastReply({
      scopeId: params.scopeId,
      botName: params.cfg.botName,
      gatewayModels: params.gatewayModels,
      stateFacts: params.plan.stateFacts,
      style: params.plan.style,
      recentMessages: recentSamples,
      triggerSpeaker: params.triggerSpeaker,
      triggerText: params.triggerText,
      allowSilentSkip: params.allowSilentSkip,
      fewShotSection: params.plan.fewShotSection,
      persona: params.persona,
      mapper: params.mapper,
      resolveDisplayName: uid => this.awareness?.roster.getDisplayLabel(params.scopeId, uid, params.mapper?.toUserRef(uid)),
      completionFn: this.completionFn,
    });
  }

  postProcessText(params: {
    readonly scopeId: string;
    readonly text: string;
    readonly cfg: HumanlikeConfig;
    readonly seed?: string;
    readonly styleId?: StyleClusterId;
    readonly effort?: HumanlikeTurnPlan['effort'];
    readonly allowDestructiveTransforms?: boolean;
  }): string[] {
    if (!params.cfg.enabled || !params.cfg.postprocessEnabled) {
      const clean = params.text.trim();
      return clean ? [clean] : [];
    }
    const state = this.states.getOrInit(params.scopeId, Date.now(), params.cfg.timezoneOffsetHours);
    const style = STYLE_PROFILES[params.styleId ?? state.styleCluster];
    const rng = createSeededRng(params.seed ?? `${params.scopeId}:${Date.now()}`);
    return postprocessReplyText(params.text, {
      config: params.cfg,
      style,
      effort: params.effort,
      rng,
      allowDestructiveTransforms: params.allowDestructiveTransforms,
    });
  }

  computeTypingDelayMs(scopeId: string, textChars: number, cfg: HumanlikeConfig, seed?: string): number {
    const rng = createSeededRng(seed ?? `${scopeId}:pace:${Date.now()}:${textChars}`);
    const typingMs = Math.ceil((textChars * 1000) / 8);
    return jitteredDelayMs(cfg.typingBasePauseMs + typingMs, cfg.typingJitterRatio, rng, 600);
  }

  recordBotSent(scopeId: string, text: string, cfg: HumanlikeConfig, isProactive = false): void {
    this.utteranceGuard.record(scopeId, text);
    this.states.recordBotSent(scopeId, Date.now(), isProactive, cfg.timezoneOffsetHours);
  }

  logDecision(params: {
    readonly cfg: HumanlikeConfig;
    readonly scopeId: string;
    readonly plan: HumanlikeTurnPlan;
    readonly bypass: 'none' | 'l0_drop' | 'l1_pool' | 'l2_fast_reply';
    readonly note?: string;
  }): void {
    if (!params.cfg.decisionLogEnabled) return;
    this.logger.record({
      ts: Date.now(),
      scopeId: params.scopeId,
      seed: params.plan.seed,
      triggerMode: params.plan.triggerMode,
      mode: params.plan.mode,
      style: params.plan.style.id,
      effort: params.plan.effort,
      intention: params.plan.intention.chosen?.id ?? null,
      utility: params.plan.intention.chosen ? Number(params.plan.intention.chosen.utility.toFixed(3)) : null,
      bypass: params.bypass,
      delayMs: params.plan.delayMs,
      ...(params.note ? { note: params.note } : {}),
    });
  }

  getStyleProfile(styleId: StyleClusterId): StyleProfile {
    return STYLE_PROFILES[styleId];
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.states.flush(),
      this.logger.flush(),
    ]);
  }
}
