import type { ChatTrigger } from './chat-triggers.js';
import type { AwarenessEngine } from '../awareness/engine.js';
import type { ActivityMetrics } from '../awareness/types.js';
import type { HumanlikeConfig } from '../config/schema.js';
import { HumanlikeDecisionLogger } from './decision-log.js';
import { buildDynamicFewShotSection } from './few-shot.js';
import { arbitrateIntention, checkPeekHysteresis, pickEffort } from './intention-engine.js';
import { postprocessReplyText } from './postprocess.js';
import { createSeededRng, jitteredDelayMs } from './rng.js';
import { HumanlikeStateEngine, STYLE_PROFILES } from './state-engine.js';
import type {
  HumanlikeMemoryHooks,
  HumanlikePlanInput,
  HumanlikeTurnPlan,
  StyleClusterId,
  StyleProfile,
} from './types.js';

export interface HumanlikeEngineOptions {
  readonly stateDir?: string;
  readonly auditDir?: string;
  readonly awareness?: AwarenessEngine;
}

const DEFAULT_FALLBACK_AFFINITY = 0.55;

export class HumanlikeEngine {
  readonly states: HumanlikeStateEngine;
  readonly logger: HumanlikeDecisionLogger;
  private awareness?: AwarenessEngine;
  private memoryHooks?: HumanlikeMemoryHooks;
  private turnSeq = 0;

  constructor(options: HumanlikeEngineOptions = {}) {
    this.states = new HumanlikeStateEngine(options.stateDir);
    this.logger = new HumanlikeDecisionLogger(options.auditDir);
    this.awareness = options.awareness;
  }

  setAwareness(awareness?: AwarenessEngine): void {
    this.awareness = awareness;
  }

  setMemoryHooks(hooks?: HumanlikeMemoryHooks): void {
    this.memoryHooks = hooks;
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

    let fewShotSection: string | undefined;
    if (cfg.fewShotEnabled && effort !== 'L0' && !isPrivate) {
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
    return {
      seed,
      triggerMode: input.triggerMode,
      effort,
      style,
      mode: state.mode,
      intention,
      stateFacts: this.states.formatStateFacts(state, userKey),
      fewShotSection,
      delayMs,
    };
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

  computeTypingDelayMs(
    scopeId: string,
    textChars: number,
    cfg: HumanlikeConfig,
    seed?: string,
    options?: { readonly isBurstFollowUp?: boolean },
  ): number {
    if (cfg.typingBasePauseMs <= 0) return 0;
    const rng = createSeededRng(seed ?? `${scopeId}:pace:${Date.now()}:${textChars}`);
    const chars = Math.max(0, Math.min(textChars, 60));
    if (options?.isBurstFollowUp) {
      const base = Math.min(Math.round(cfg.typingBasePauseMs * 0.35), 600);
      const typingMs = Math.ceil((chars * 1000) / 22);
      return Math.min(1800, jitteredDelayMs(base + typingMs, cfg.typingJitterRatio, rng, 350));
    }
    const base = Math.min(cfg.typingBasePauseMs, 1400);
    const typingMs = Math.ceil((chars * 1000) / 18);
    return Math.min(2600, jitteredDelayMs(base + typingMs, cfg.typingJitterRatio, rng, 450));
  }

  recordBotSent(scopeId: string, cfg: HumanlikeConfig): void {
    this.states.recordBotSent(scopeId, Date.now(), false, cfg.timezoneOffsetHours);
  }

  recordProactiveTrigger(scopeId: string, cfg: HumanlikeConfig): void {
    this.states.recordProactiveTrigger(scopeId, Date.now(), cfg.timezoneOffsetHours);
  }

  recordProactiveReply(scopeId: string, cfg: HumanlikeConfig): void {
    this.states.recordProactiveReply(scopeId, Date.now(), cfg.timezoneOffsetHours);
  }

  logInteraction(scopeId: string, cfg: HumanlikeConfig, triggerMode: ChatTrigger, action: string, success: boolean): void {
    if (!cfg.decisionLogEnabled) return;
    const state = this.states.getSnapshot(scopeId);
    const ts = Date.now();
    this.logger.record({
      ts, scopeId, triggerMode, seed: triggerMode + '-' + ts + '-' + ++this.turnSeq,
      mode: state?.mode ?? 'lurking', style: state?.styleCluster ?? 'casual',
      effort: triggerMode === 'repeat_break' ? 'L3' : success ? 'L1' : 'L0',
      intention: action, utility: null, delayMs: 0,
      bypass: !success ? 'l0_drop' : triggerMode === 'repeat_break' ? 'none' : 'interaction',
    });
  }

  logDecision(params: {
    readonly cfg: HumanlikeConfig;
    readonly scopeId: string;
    readonly plan: HumanlikeTurnPlan;
    readonly bypass: 'none' | 'l0_drop';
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
