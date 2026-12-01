import type { RoleName, SandboxLevel } from '../config/schema.js';
import type { QQSenderRole } from '../../onebot/protocol.js';

export interface ActorIdentity {
  readonly scopeId: string;
  readonly userId: number;
  readonly qqRole?: QQSenderRole;
  readonly displayName?: string;
}

export interface EffectivePermissions {
  readonly role: RoleName;
  readonly canTrigger: boolean;
  readonly canProactiveTarget: boolean;
  readonly sandboxLevel: SandboxLevel;
  readonly allowedTools: readonly string[];
  readonly allowedMcpServers: readonly string[];
  readonly userRatePerMin: number;
  readonly groupRatePerMin: number;
  readonly superadminExempt: boolean;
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
