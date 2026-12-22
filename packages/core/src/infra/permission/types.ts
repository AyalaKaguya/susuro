import type { ToolGroupFlags } from './tool-groups.js';
import type { ChatCapabilities, RoleName, SandboxLevel } from '../config/schema.js';
import type { QQSenderRole } from '../../onebot/protocol.js';

export interface ActorIdentity {
  readonly scopeId: string;
  readonly userId: number;
  readonly qqRole?: QQSenderRole;
  readonly displayName?: string;
  readonly privateSubType?: 'friend' | 'group' | 'other';
  readonly sourceGroupId?: number;
  readonly syntheticRole?: RoleName;
}

export interface EffectivePermissions {
  readonly role: RoleName;
  readonly isBlocked: boolean;
  readonly canTrigger: boolean;
  readonly canProactiveTarget: boolean;
  readonly sandboxLevel: SandboxLevel;
  readonly allowedTools: readonly string[];
  readonly allowedMcpServers: readonly string[];
  readonly chatCapabilities: ChatCapabilities;
  readonly toolGroups: ToolGroupFlags;
  readonly userRatePerMin: number;
  readonly groupRatePerMin: number;
  readonly adminExempt: boolean;
}

export interface TriggerCheckResult {
  readonly allowed: boolean;
  readonly reason: string;
  readonly retryAfterMs?: number;
  readonly permissions: EffectivePermissions;
}

export interface AuditEvent {
  readonly ts?: string;
  readonly kind:
    | 'trigger'
    | 'rate_limit'
    | 'tool_permission'
    | 'sandbox_exec'
    | 'workspace_read'
    | 'workspace_write'
    | 'admin_action'
    | 'firewall_inbound'
    | 'firewall_outbound';
  readonly scopeId: string;
  readonly userId?: number;
  readonly role?: RoleName;
  readonly action: string;
  readonly allowed: boolean;
  readonly reason: string;
  readonly meta?: Record<string, unknown>;
}
