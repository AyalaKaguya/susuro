import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HumanlikeConfig } from '../config/schema.js';
import { toSafeScopeKey } from '../sandbox/workspace.js';
import { createSeededRng, weightedSample, type SeededRng } from './rng.js';
import type { AgentMode, HumanlikeScopeState, StyleClusterId, StyleProfile } from './types.js';

export const STYLE_PROFILES: Readonly<Record<StyleClusterId, StyleProfile>> = Object.freeze({
  sleepy_slacker: {
    id: 'sleepy_slacker',
    label: '困倦摸鱼',
    avgLen: 10,
    splitProb: 0.15,
    stripTrailingPeriod: true,
    typoMultiplier: 1.5,
    hintText: '有点犯困懒得打长字，能一两个词糊弄过去就简短回',
  },
  casual: {
    id: 'casual',
    label: '日常随和',
    avgLen: 18,
    splitProb: 0.35,
    stripTrailingPeriod: true,
    typoMultiplier: 1.0,
    hintText: '平时在熟人群里随口聊天的状态，短句口语',
  },
  hyper_talker: {
    id: 'hyper_talker',
    label: '精神冒泡',
    avgLen: 26,
    splitProb: 0.55,
    stripTrailingPeriod: true,
    typoMultiplier: 1.2,
    hintText: '精力不错爱接茬，回复轻快自然，每句完整不硬拆',
  },
  cold: {
    id: 'cold',
    label: '高冷简短',
    avgLen: 8,
    splitProb: 0.05,
    stripTrailingPeriod: true,
    typoMultiplier: 0.4,
    hintText: '懒得废话，回复克制偏冷、言简意赅',
  },
  sarcastic: {
    id: 'sarcastic',
    label: '熟人嘴欠',
    avgLen: 15,
    splitProb: 0.25,
    stripTrailingPeriod: true,
    typoMultiplier: 0.8,
    hintText: '跟熟人开玩笑吐槽的状态，轻微调侃但不带恶意',
  },
});

const PERSIST_DEBOUNCE_MS = 1500;
const PATIENCE_REGEN_PER_MS = 0.2 / (10 * 60_000);
const ENERGY_RATE_PER_MS = 0.5 / (30 * 60_000);
const VALENCE_REVERT_PER_MS = 0.4 / (20 * 60_000);
const BATTERY_REGEN_PER_MS = 0.3 / (45 * 60_000);
const FRUSTRATION_WINDOW_MS = 5 * 60_000;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function localHourAndDayKey(nowMs: number, offsetHours: number): { hour: number; dayKey: string } {
  const shifted = new Date(nowMs + offsetHours * 3_600_000);
  const hour = shifted.getUTCHours();
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return { hour, dayKey: `${y}-${m}-${d}` };
}

export function circadianTarget(hour: number): number {
  if (hour >= 1 && hour < 7) return 0.15;
  if (hour >= 7 && hour < 10) return 0.55;
  if (hour >= 10 && hour < 14) return 0.78;
  if (hour >= 14 && hour < 17) return 0.68;
  if (hour >= 17 && hour < 23) return 0.85;
  return 0.42;
}

export function deriveMode(state: HumanlikeScopeState, hour: number, rng: SeededRng): AgentMode {
  if (hour >= 1 && hour < 7 && state.energy < 0.28) return 'sleeping';
  if (state.valence < -0.45 && state.socialBattery < 0.35) return 'cooldown';
  if (state.energy >= 0.65 && state.socialBattery >= 0.45) return 'chatting';
  if (state.energy < 0.42) return rng() < 0.5 ? 'busy' : 'lurking';
  return 'lurking';
}

function chooseNextStyle(state: HumanlikeScopeState, hour: number, allowSarcastic: boolean, rng: SeededRng): StyleClusterId {
  const night = hour >= 23 || hour < 7;
  const weights: Array<{ item: StyleClusterId; weight: number }> = [
    { item: 'casual', weight: 0.45 },
    { item: 'sleepy_slacker', weight: (night ? 0.4 : 0.15) + (1 - state.energy) * 0.25 },
    { item: 'hyper_talker', weight: state.energy * 0.35 + Math.max(0, state.valence) * 0.2 },
    { item: 'cold', weight: 0.1 + Math.max(0, -state.valence) * 0.3 },
    { item: 'sarcastic', weight: allowSarcastic ? 0.15 + Math.max(0, -state.valence) * 0.15 : 0 },
  ];
  return weightedSample(weights, rng);
}

/**
 * Per-scope lightweight state machine with circadian energy, sticky style clusters,
 * frustration feedback, and optional debounced disk persistence.
 */
export class HumanlikeStateEngine {
  private readonly states = new Map<string, HumanlikeScopeState>();
  private readonly hydrated = new Set<string>();
  private readonly dirtyScopes = new Set<string>();
  private readonly persistTimers = new Map<string, NodeJS.Timeout>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(private readonly storageDir?: string) {}

  private stateFilePath(scopeId: string): string | null {
    if (!this.storageDir) return null;
    return path.join(this.storageDir, `${toSafeScopeKey(scopeId)}.json`);
  }

  async hydrate(scopeId: string): Promise<void> {
    if (this.hydrated.has(scopeId) || !this.storageDir) return;
    this.hydrated.add(scopeId);
    const filePath = this.stateFilePath(scopeId);
    if (!filePath) return;
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<HumanlikeScopeState>;
      if (parsed && typeof parsed === 'object' && typeof parsed.energy === 'number') {
        const current = this.states.get(scopeId);
        if (!current) {
          this.states.set(scopeId, {
            mode: parsed.mode ?? 'lurking',
            energy: clamp(parsed.energy, 0, 1),
            valence: clamp(parsed.valence ?? 0.1, -1, 1),
            arousal: clamp(parsed.arousal ?? 0.35, 0, 1),
            socialBattery: clamp(parsed.socialBattery ?? 0.75, 0, 1),
            patience: parsed.patience && typeof parsed.patience === 'object' ? { ...parsed.patience } : {},
            styleCluster: parsed.styleCluster && STYLE_PROFILES[parsed.styleCluster] ? parsed.styleCluster : 'casual',
            styleUntil: typeof parsed.styleUntil === 'number' ? parsed.styleUntil : 0,
            lastEvolvedAt: typeof parsed.lastEvolvedAt === 'number' ? parsed.lastEvolvedAt : Date.now(),
            lastSpokeAt: typeof parsed.lastSpokeAt === 'number' ? parsed.lastSpokeAt : 0,
            lastProactiveAt: typeof parsed.lastProactiveAt === 'number' ? parsed.lastProactiveAt : 0,
            lastProactiveAttemptAt: parsed.lastProactiveAttemptAt,
            proactiveAttemptAnswered: parsed.proactiveAttemptAnswered,
            proactiveDayKey: typeof parsed.proactiveDayKey === 'string' ? parsed.proactiveDayKey : '',
            proactiveCountToday: typeof parsed.proactiveCountToday === 'number' ? parsed.proactiveCountToday : 0,
            peekArmed: parsed.peekArmed ?? true,
            consecutiveBotTurns: typeof parsed.consecutiveBotTurns === 'number' ? parsed.consecutiveBotTurns : 0,
            perPersonCooldownUntil: parsed.perPersonCooldownUntil && typeof parsed.perPersonCooldownUntil === 'object'
              ? { ...parsed.perPersonCooldownUntil }
              : {},
          });
        }
      }
    } catch {
      // missing or corrupted state starts fresh
    }
  }

  getOrInit(scopeId: string, now = Date.now(), timezoneOffsetHours = 8): HumanlikeScopeState {
    let state = this.states.get(scopeId);
    if (!state) {
      const { hour, dayKey } = localHourAndDayKey(now, timezoneOffsetHours);
      const initEnergy = circadianTarget(hour);
      state = {
        mode: initEnergy < 0.25 ? 'sleeping' : initEnergy >= 0.65 ? 'chatting' : 'lurking',
        energy: initEnergy,
        valence: 0.15,
        arousal: 0.35,
        socialBattery: 0.75,
        patience: {},
        styleCluster: initEnergy < 0.35 ? 'sleepy_slacker' : 'casual',
        styleUntil: now + 90 * 60_000,
        lastEvolvedAt: now,
        lastSpokeAt: 0,
        lastProactiveAt: 0,
        proactiveDayKey: dayKey,
        proactiveCountToday: 0,
        peekArmed: true,
        consecutiveBotTurns: 0,
        perPersonCooldownUntil: {},
      };
      this.states.set(scopeId, state);
    }
    return state;
  }

  evolve(
    scopeId: string,
    now: number,
    cfg: HumanlikeConfig,
    seed: string,
    allowSarcastic = false,
  ): HumanlikeScopeState {
    const state = this.getOrInit(scopeId, now, cfg.timezoneOffsetHours);
    const rng = createSeededRng(seed);
    const dt = Math.max(0, now - state.lastEvolvedAt);
    const { hour, dayKey } = localHourAndDayKey(now, cfg.timezoneOffsetHours);

    if (state.proactiveDayKey !== dayKey) {
      state.proactiveDayKey = dayKey;
      state.proactiveCountToday = 0;
      state.perPersonCooldownUntil = {};
    }

    if (dt > 0) {
      const targetE = circadianTarget(hour);
      state.energy = clamp(state.energy + (targetE - state.energy) * Math.min(1, ENERGY_RATE_PER_MS * dt), 0.05, 1);
      const noise = (rng() * 2 - 1) * 0.06;
      state.valence = clamp(state.valence + (0.12 - state.valence) * Math.min(1, VALENCE_REVERT_PER_MS * dt) + noise, -1, 1);
      state.arousal = clamp(state.arousal * Math.exp(-dt / (25 * 60_000)) + 0.25 * (1 - Math.exp(-dt / (25 * 60_000))), 0, 1);
      state.socialBattery = clamp(state.socialBattery + BATTERY_REGEN_PER_MS * dt, 0, 1);

      for (const [key, val] of Object.entries(state.patience)) {
        const nextVal = clamp(val + PATIENCE_REGEN_PER_MS * dt, 0, 1);
        if (nextVal >= 0.98) {
          delete state.patience[key];
        } else {
          state.patience[key] = nextVal;
        }
      }
      state.lastEvolvedAt = now;
    }

    // Frustration feedback: if last proactive attempt went unanswered past FRUSTRATION_WINDOW_MS
    if (
      state.lastProactiveAttemptAt !== undefined
      && state.proactiveAttemptAnswered === false
      && now - state.lastProactiveAttemptAt >= FRUSTRATION_WINDOW_MS
    ) {
      state.socialBattery = clamp(state.socialBattery - 0.28, 0, 1);
      state.proactiveAttemptAnswered = undefined;
      state.lastProactiveAttemptAt = undefined;
    }

    if (now >= state.styleUntil) {
      state.styleCluster = chooseNextStyle(state, hour, allowSarcastic, rng);
      const dwellMinutes = 30 + Math.floor(rng() * 210);
      state.styleUntil = now + dwellMinutes * 60_000;
    } else if (!allowSarcastic && state.styleCluster === 'sarcastic') {
      state.styleCluster = 'casual';
    }

    state.mode = deriveMode(state, hour, rng);
    this.schedulePersist(scopeId);
    return state;
  }

  recordInbound(scopeId: string, userKey: string, text: string, now: number, timezoneOffsetHours = 8): void {
    const state = this.getOrInit(scopeId, now, timezoneOffsetHours);
    if (state.lastProactiveAttemptAt !== undefined && state.proactiveAttemptAnswered === false) {
      if (now - state.lastProactiveAttemptAt <= FRUSTRATION_WINDOW_MS) {
        state.proactiveAttemptAnswered = true;
        state.socialBattery = clamp(state.socialBattery + 0.08, 0, 1);
      }
    }
    const curPatience = state.patience[userKey] ?? 0.9;
    const isPushy = /[?？]{2,}|在吗|快回|为什么不/u.test(text);
    const delta = isPushy ? -0.14 : -0.04;
    state.patience[userKey] = clamp(curPatience + delta, 0, 1);
    state.consecutiveBotTurns = 0;
    this.schedulePersist(scopeId);
  }

  recordBotSent(scopeId: string, now: number, isProactive: boolean, timezoneOffsetHours = 8): void {
    const state = this.getOrInit(scopeId, now, timezoneOffsetHours);
    state.lastSpokeAt = now;
    state.energy = clamp(state.energy - 0.025, 0.05, 1);
    state.consecutiveBotTurns += 1;
    if (isProactive) {
      this.recordProactiveTrigger(scopeId, now, timezoneOffsetHours);
      this.recordProactiveReply(scopeId, now, timezoneOffsetHours);
    }
    this.schedulePersist(scopeId);
  }

  recordProactiveTrigger(scopeId: string, now: number, timezoneOffsetHours = 8): void {
    const state = this.getOrInit(scopeId, now, timezoneOffsetHours);
    const { dayKey } = localHourAndDayKey(now, timezoneOffsetHours);
    if (state.proactiveDayKey !== dayKey) {
      state.proactiveDayKey = dayKey;
      state.proactiveCountToday = 0;
      state.perPersonCooldownUntil = {};
    }
    state.lastProactiveAt = now;
    state.proactiveCountToday += 1;
    this.schedulePersist(scopeId);
  }

  recordProactiveReply(scopeId: string, now: number, timezoneOffsetHours = 8): void {
    const state = this.getOrInit(scopeId, now, timezoneOffsetHours);
    state.lastProactiveAttemptAt = now;
    state.proactiveAttemptAnswered = false;
    state.socialBattery = clamp(state.socialBattery - 0.12, 0, 1);
    this.schedulePersist(scopeId);
  }

  getPatience(scopeId: string, userKey: string): number {
    return this.states.get(scopeId)?.patience[userKey] ?? 0.9;
  }

  getSnapshot(scopeId: string): HumanlikeScopeState | undefined {
    const state = this.states.get(scopeId);
    if (!state) return undefined;
    return {
      ...state,
      patience: { ...state.patience },
      perPersonCooldownUntil: { ...state.perPersonCooldownUntil },
    };
  }

  async readOrHydrateSnapshot(
    scopeId: string,
    now = Date.now(),
    timezoneOffsetHours = 8,
  ): Promise<HumanlikeScopeState> {
    await this.hydrate(scopeId);
    const existing = this.states.get(scopeId);
    if (existing) {
      return {
        ...existing,
        patience: { ...existing.patience },
        perPersonCooldownUntil: { ...existing.perPersonCooldownUntil },
      };
    }
    const { hour, dayKey } = localHourAndDayKey(now, timezoneOffsetHours);
    const initEnergy = circadianTarget(hour);
    return {
      mode: initEnergy < 0.25 ? 'sleeping' : initEnergy >= 0.65 ? 'chatting' : 'lurking',
      energy: initEnergy,
      valence: 0.15,
      arousal: 0.35,
      socialBattery: 0.75,
      patience: {},
      styleCluster: initEnergy < 0.35 ? 'sleepy_slacker' : 'casual',
      styleUntil: now + 90 * 60_000,
      lastEvolvedAt: now,
      lastSpokeAt: 0,
      lastProactiveAt: 0,
      proactiveDayKey: dayKey,
      proactiveCountToday: 0,
      peekArmed: true,
      consecutiveBotTurns: 0,
      perPersonCooldownUntil: {},
    };
  }

  formatStateFacts(state: HumanlikeScopeState, userKey: string): string {
    const style = STYLE_PROFILES[state.styleCluster];
    const patience = state.patience[userKey] ?? 0.9;
    const energyDesc = state.energy < 0.35 ? '有点困倦' : state.energy > 0.72 ? '精力不错' : '状态一般';
    const valenceDesc = state.valence < -0.25 ? '心情一般偏烦躁' : state.valence > 0.3 ? '心情挺好' : '情绪平稳';
    const patienceDesc = patience < 0.3 ? '，对当前提问者耐心偏低' : '';
    return [
      `- 当前状态：${energyDesc}、${valenceDesc}${patienceDesc}（模式：${state.mode}）`,
      `- 近期说话习惯（${style.label}）：${style.hintText}`,
    ].join('\n');
  }

  private schedulePersist(scopeId: string): void {
    if (!this.storageDir) return;
    this.dirtyScopes.add(scopeId);
    if (this.persistTimers.has(scopeId)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(scopeId);
      void this.persistScope(scopeId).catch(() => {});
    }, PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this.persistTimers.set(scopeId, timer);
  }

  private async persistScope(scopeId: string): Promise<void> {
    if (!this.storageDir) return;
    const prev = this.inflight.get(scopeId);
    if (prev) await prev.catch(() => {});
    const state = this.states.get(scopeId);
    const filePath = this.stateFilePath(scopeId);
    if (!state || !filePath) {
      this.dirtyScopes.delete(scopeId);
      return;
    }
    this.dirtyScopes.delete(scopeId);
    const task = (async () => {
      await mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      await writeFile(tmp, JSON.stringify(state), 'utf8');
      await rename(tmp, filePath);
    })();
    this.inflight.set(scopeId, task);
    try {
      await task;
    } finally {
      if (this.inflight.get(scopeId) === task) this.inflight.delete(scopeId);
    }
  }

  async flush(): Promise<void> {
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    const scopes = new Set([...this.dirtyScopes, ...this.inflight.keys()]);
    await Promise.allSettled([...scopes].map(scope => this.persistScope(scope)));
  }
}
