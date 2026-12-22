import type { ForwardNode, QQAction, QQInbound, QQSendSegment } from '../../onebot/protocol.js';

export type InboundFirewallAction = 'allow' | 'block' | 'sanitize' | 'flag';
export type OutboundFirewallAction = 'allow' | 'block' | 'redact';

export type FirewallStageId =
  | 'message_source'
  | 'admission'
  | 'user_blacklist'
  | 'inbound_fulltext'
  | 'inbound_semantic'
  | 'social_media'
  | 'group_context'
  | 'protocol_match'
  | 'memory_ingest'
  | 'group_prompt'
  | 'inbound_rewrite'
  | 'humanlike'
  | 'agent_downstream'
  | 'outbound_fulltext'
  | 'outbound_semantic'
  | 'outbound_rewrite'
  | 'outbound_processing';

export type FirewallStageStatus =
  | 'pass'
  | 'block'
  | 'sanitize'
  | 'flag'
  | 'redact'
  | 'skipped'
  | 'downstream'
  | 'not_reached';

export interface FirewallStageTrace {
  readonly stageId: FirewallStageId;
  readonly isFirewallStage: boolean;
  readonly status: FirewallStageStatus;
  readonly reason: string;
  readonly rule?: string;
  readonly durationMs: number;
  readonly detail?: Record<string, unknown>;
  readonly matches?: readonly FirewallMatch[];
}

export interface FirewallMatch {
  readonly rule: string;
  readonly target: string;
}

export interface FirewallStageStats {
  readonly passed: number;
  readonly blocked: number;
  readonly modified: number;
  readonly flagged: number;
  readonly lastTriggeredAt: number | null;
  readonly lastReason: string | null;
}

export interface FirewallDecisionRecord {
  readonly id: string;
  readonly ts: number;
  readonly direction: 'inbound' | 'outbound';
  readonly scopeId: string;
  readonly userId?: number;
  readonly stageId: FirewallStageId;
  readonly status: FirewallStageStatus;
  readonly allowed: boolean;
  readonly reason: string;
  readonly rule?: string;
  readonly preview: string;
}

export interface InboundInspectOptions {
  readonly replyText?: string;
  readonly actorRole?: string;
  readonly actorBlocked?: boolean;
  readonly dryRun?: boolean;
}

export interface InboundFirewallVerdict {
  readonly allowed: boolean;
  readonly action: InboundFirewallAction;
  readonly reason: string;
  readonly rule?: string;
  readonly stageId?: FirewallStageId;
  readonly stages?: readonly FirewallStageTrace[];
  readonly inbound: QQInbound;
  readonly riskNote?: string;
  readonly groupPrompt?: string;
}

export interface OutboundDeliveryReceipt {
  readonly sentAt: number;
  readonly messageId?: string;
}

export interface OutboundFirewallRequest {
  readonly scopeId: string;
  readonly action: QQAction['action'];
  readonly text: string;
  /** Immutable text of a newly generated attachment. The upload's display name stays in text. */
  readonly attachmentText?: string;
  readonly segments?: readonly QQSendSegment[];
  readonly forwardNodes?: readonly ForwardNode[];
  readonly forwardReferenceTexts?: Readonly<Record<string, string>>;
  readonly contextMessages?: readonly string[];
  /** The caller will complete the reservation with the actual delivery outcome. */
  readonly trackDelivery?: boolean;
  readonly forceResend?: boolean;
  readonly dryRun?: boolean;
  readonly now?: number;
}

export interface OutboundFirewallVerdict {
  readonly allowed: boolean;
  readonly action: OutboundFirewallAction;
  readonly reason: string;
  readonly rule?: string;
  readonly stageId?: FirewallStageId;
  readonly stages?: readonly FirewallStageTrace[];
  readonly text: string;
  readonly segments?: readonly QQSendSegment[];
  readonly forwardNodes?: readonly ForwardNode[];
  readonly previousDelivery?: OutboundDeliveryReceipt;
  readonly finishDelivery?: (outcome: 'confirmed' | 'rejected' | 'unknown', at: number, messageId?: string) => void;
}
