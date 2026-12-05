import type { HumanlikeConfig } from '../config/schema.js';
import type { ActivityMetrics, TriggerMode } from '../awareness/types.js';
import type { QQInbound } from '../../onebot/protocol.js';
import type { OpaqueIdMapper } from '../../bridge/opaque-ids.js';

export type AgentMode = 'sleeping' | 'busy' | 'lurking' | 'chatting' | 'peeking' | 'cooldown';

export type StyleClusterId = 'sleepy_slacker' | 'casual' | 'hyper_talker' | 'cold' | 'sarcastic';

export type EffortLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

export type IntentionLayer = 'explicit' | 'commitment' | 'reactive' | 'proactive';

export interface StyleProfile {
  readonly id: StyleClusterId;
  readonly label: string;
  readonly avgLen: number;
  readonly splitProb: number;
  readonly stripTrailingPeriod: boolean;
  readonly typoMultiplier: number;
  readonly hintText: string;
}

export interface HumanlikeScopeState {
  mode: AgentMode;
  energy: number;
  valence: number;
  arousal: number;
  socialBattery: number;
  patience: Record<string, number>;
  styleCluster: StyleClusterId;
  styleUntil: number;
  lastEvolvedAt: number;
  lastSpokeAt: number;
  lastProactiveAt: number;
  lastProactiveAttemptAt?: number;
  proactiveAttemptAnswered?: boolean;
  proactiveDayKey: string;
  proactiveCountToday: number;
  peekArmed: boolean;
  consecutiveBotTurns: number;
  perPersonCooldownUntil: Record<string, number>;
}

export interface IntentionCandidate {
  readonly id: string;
  readonly layer: IntentionLayer;
  readonly utility: number;
  readonly reason: string;
}

export interface IntentionDecision {
  readonly chosen: IntentionCandidate | null;
  readonly candidates: readonly IntentionCandidate[];
}

export interface DecisionLogRecord {
  readonly ts: number;
  readonly scopeId: string;
  readonly seed: string;
  readonly triggerMode: TriggerMode | 'peek_hot_chat';
  readonly mode: AgentMode;
  readonly style: StyleClusterId;
  readonly effort: EffortLevel;
  readonly intention: string | null;
  readonly utility: number | null;
  readonly bypass: 'none' | 'l0_drop' | 'l1_pool' | 'l2_fast_reply';
  readonly delayMs: number;
  readonly note?: string;
}

export interface HumanlikeMemoryHooks {
  getGroupSlang?(scopeId: string): readonly string[] | Promise<readonly string[]>;
  getPersonAffinity?(scopeId: string, userId: number): number | Promise<number>;
}

export interface RecentHumanSample {
  readonly userId: number;
  readonly displayName?: string;
  readonly text: string;
  readonly ts: number;
}

export interface HumanlikeTurnPlan {
  readonly seed: string;
  readonly triggerMode: TriggerMode | 'peek_hot_chat';
  readonly effort: EffortLevel;
  readonly style: StyleProfile;
  readonly mode: AgentMode;
  readonly intention: IntentionDecision;
  readonly stateFacts: string;
  readonly fewShotSection?: string;
  readonly l1Candidate?: string;
  readonly delayMs: number;
  readonly canUseFastReply: boolean;
}

export interface HumanlikePlanInput {
  readonly scopeId: string;
  readonly inbound: QQInbound;
  readonly triggerMode: TriggerMode | 'peek_hot_chat';
  readonly config: HumanlikeConfig;
  readonly activity?: ActivityMetrics;
  readonly mapper?: OpaqueIdMapper;
  readonly now?: number;
  readonly hasAttachments?: boolean;
  readonly allowSilentSkip?: boolean;
  readonly nameMention?: boolean;
}
