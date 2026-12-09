import type { QQSenderRole } from '../../onebot/protocol.js';

export interface MemberProfile {
  readonly userId: number;
  readonly nickname?: string;
  readonly card?: string;
  readonly role?: QQSenderRole;
  readonly sex?: string;
  readonly age?: number;
  readonly area?: string;
  readonly level?: string;
  readonly title?: string;
  readonly joinTime?: number;
  readonly lastSentTime?: number;
  readonly lastActiveAt?: number;
}

export interface GroupRoster {
  readonly groupId: string;
  readonly groupName?: string;
  readonly memberCount?: number;
  readonly maxMemberCount?: number;
  readonly groupMemo?: string;
  readonly groupCreateTime?: number;
  readonly groupLevel?: number;
  readonly members: ReadonlyMap<number, MemberProfile>;
  readonly updatedAt: number;
}

export type ActivityLevel = 'quiet' | 'normal' | 'heated' | 'flooding';

export interface ActivityMetrics {
  readonly msgs1m: number;
  readonly msgs5m: number;
  readonly msgs15m: number;
  readonly activeSpeakers5m: number;
  readonly idleMs: number;
  readonly isFlooding: boolean;
  readonly level: ActivityLevel;
  readonly recentRecalls5m: number;
  readonly recentPokes5m: number;
}

export interface ReplyThreadEntry {
  readonly messageId: string;
  readonly userId: number;
  readonly speakerLabel: string;
  readonly text: string;
  readonly ts: number;
}

export interface AwarenessSnapshot {
  readonly scopeId: string;
  readonly groupName?: string;
  readonly memberCount?: number;
  readonly activity: ActivityMetrics;
  readonly activeSpeakerLabels: readonly string[];
  readonly replyChain: readonly ReplyThreadEntry[];
  readonly formattedSection: string;
}

export type TriggerMode = 'none' | 'explicit' | 'name_mention' | 'follow_up' | 'ambient';

export interface WakeWordMatch {
  readonly word: string;
  readonly persona?: string;
}

export interface InterventionDecision {
  readonly trigger: boolean;
  readonly mode: TriggerMode;
  readonly reason: string;
  readonly allowSilentSkip: boolean;
  readonly wakeWord?: WakeWordMatch;
}

export type TimelineEntryKind = 'message' | 'bot_reply' | 'recall' | 'poke';

export interface TimelineReplyPreview {
  readonly messageId: string;
  readonly userId: number;
  readonly displayName: string;
  readonly text: string;
}

export interface GroupTimelineEntry {
  readonly id: string;
  readonly messageId?: string;
  readonly kind: TimelineEntryKind;
  readonly userId: number;
  readonly displayName: string;
  readonly qqRole?: QQSenderRole;
  readonly isBot: boolean;
  readonly text: string;
  readonly ts: number;
  readonly replyToMsgId?: string;
  readonly replyPreview?: TimelineReplyPreview;
  readonly mentionedUserIds: readonly number[];
  readonly mentionedLabels: readonly string[];
  readonly isAtBot: boolean;
  readonly imageCount: number;
  readonly hasForward: boolean;
  readonly recalled?: boolean;
}

export interface GroupTopicTerm {
  readonly term: string;
  readonly count: number;
}

export interface GroupThreadSummary {
  readonly rootMessageId: string;
  readonly rootUserId: number;
  readonly rootSpeaker: string;
  readonly rootText: string;
  readonly replyCount: number;
  readonly participants: readonly string[];
  readonly lastTs: number;
}

export interface GroupSpeakerStat {
  readonly userId: number;
  readonly displayName: string;
  readonly qqRole?: QQSenderRole;
  readonly isBot: boolean;
  readonly messageCount: number;
  readonly lastActiveAt: number;
  readonly lastMessagePreview: string;
}

export interface GroupConversationDigest {
  readonly headline: string;
  readonly topics: readonly GroupTopicTerm[];
  readonly recentQuestionCount: number;
  readonly botReplyCount: number;
  readonly imageCount: number;
  readonly lastMessageAt: number | null;
}
