import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { evaluatePermission, type PermissionDecision } from '../../acp/policy.js';
import type { ChatCapabilities, EffectiveGroupConfig, RoleName, SusuroConfig } from '../config/schema.js';
import type { TriggerMode } from '../awareness/types.js';
import { AuditLogger } from './audit.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';
import type { ActorIdentity, EffectivePermissions, TriggerCheckResult } from './types.js';

export interface ConfigProvider {
  get(): SusuroConfig;
  getEffectiveGroupConfig(scopeId: string): EffectiveGroupConfig;
}

export type GroupMembershipResolver = (userId: number, managedGroupIds: readonly number[]) => boolean;

const BLOCKED_CHAT_CAPABILITIES: ChatCapabilities = Object.freeze({
  richOutbound: false,
  memoryAccess: false,
  scheduledTasks: false,
  adminActions: false,
});

function extractMcpServerName(request: RequestPermissionRequest): string | undefined {
  const toolCall = request.toolCall;
  const rawInput = toolCall.rawInput;
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    const server = typeof rec.server === 'string' ? rec.server.trim().toLowerCase() : '';
    if (server) return server;
    const serverName = typeof rec.serverName === 'string' ? rec.serverName.trim().toLowerCase() : '';
    if (serverName) return serverName;
  }

  for (const rawCandidate of [toolCall.title, toolCall.name]) {
    const candidate = typeof rawCandidate === 'string' ? rawCandidate.trim().toLowerCase() : '';
    if (!candidate) continue;
    const dotMatch = candidate.match(/^mcp\.([a-z0-9_-]+)\./u);
    if (dotMatch?.[1]) return dotMatch[1];
    const doubleUnderscoreMatch = candidate.match(/^mcp__([a-z0-9_-]+)__/u);
    if (doubleUnderscoreMatch?.[1]) return doubleUnderscoreMatch[1];
    const colonMatch = candidate.match(/^mcp:([a-z0-9_-]+)$/u);
    if (colonMatch?.[1]) return colonMatch[1];
  }
  return undefined;
}

function isMcpServerAllowed(serverName: string, allowedMcpServers: readonly string[]): boolean {
  const normalizedTarget = serverName.trim().toLowerCase();
  return allowedMcpServers.some(entry => {
    const rule = entry.trim().toLowerCase();
    return rule === '*' || rule === normalizedTarget;
  });
}

function allowPermissionDecision(request: RequestPermissionRequest, reason: string): PermissionDecision {
  const option = request.options.find(opt => opt.kind === 'allow_once')
    ?? request.options.find(opt => opt.kind === 'allow_always');
  if (option) {
    return {
      allowed: true,
      reason,
      response: { outcome: { outcome: 'selected', optionId: option.optionId } },
    };
  }
  return evaluatePermission(request, ['*']);
}

function denyPermissionDecision(request: RequestPermissionRequest, reason: string): PermissionDecision {
  const option = request.options.find(opt => opt.kind === 'reject_once')
    ?? request.options.find(opt => opt.kind === 'reject_always');
  return {
    allowed: false,
    reason,
    response: option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } },
  };
}

/**
 * 3-tier RBAC (stranger / member / admin), rate-limiting, and dynamic ACP/MCP gatekeeper.
 */
export class PermissionEngine {
  private readonly limiter = new SlidingWindowRateLimiter();
  readonly audit: AuditLogger;
  private membershipResolver?: GroupMembershipResolver;

  constructor(
    private readonly configProvider: ConfigProvider,
    auditLogger?: AuditLogger,
    membershipResolver?: GroupMembershipResolver,
  ) {
    this.audit = auditLogger ?? new AuditLogger(() => {
      const cfg = this.configProvider.get().permissions;
      return { enabled: cfg.auditEnabled, auditDir: cfg.auditDir };
    });
    this.membershipResolver = membershipResolver;
  }

  setMembershipResolver(resolver?: GroupMembershipResolver): void {
    this.membershipResolver = resolver;
  }

  isBlocked(actor: ActorIdentity): boolean {
    const effective = this.configProvider.getEffectiveGroupConfig(actor.scopeId);
    return effective.permissions.legacyBlockedUsers.includes(actor.userId);
  }

  resolveRole(actor: ActorIdentity): RoleName {
    if (actor.syntheticRole && actor.userId <= 0) {
      return actor.syntheticRole;
    }
    const rootCfg = this.configProvider.get();
    const effective = this.configProvider.getEffectiveGroupConfig(actor.scopeId);
    const userKey = String(actor.userId);
    const explicit = effective.permissions.userRoles[userKey];

    if (rootCfg.qq.highPrivilegeIds.includes(actor.userId) || explicit === 'admin') {
      return 'admin';
    }
    if (explicit === 'member' || explicit === 'stranger') {
      return explicit;
    }

    if (!actor.scopeId.startsWith('private:')) {
      return 'member';
    }

    if (
      actor.privateSubType === 'group'
      && actor.sourceGroupId !== undefined
      && rootCfg.qq.groupIds.includes(actor.sourceGroupId)
    ) {
      return 'member';
    }

    if (this.membershipResolver?.(actor.userId, rootCfg.qq.groupIds)) {
      return 'member';
    }

    return 'stranger';
  }

  resolvePermissions(actor: ActorIdentity): EffectivePermissions {
    const role = this.resolveRole(actor);
    const effective = this.configProvider.getEffectiveGroupConfig(actor.scopeId);
    if (this.isBlocked(actor)) {
      return Object.freeze({
        role,
        isBlocked: true,
        canTrigger: false,
        canProactiveTarget: false,
        sandboxLevel: 'none',
        allowedTools: Object.freeze([]),
        allowedMcpServers: Object.freeze([]),
        chatCapabilities: BLOCKED_CHAT_CAPABILITIES,
        userRatePerMin: 0,
        groupRatePerMin: effective.permissions.rateLimit.groupPerMinute,
        adminExempt: false,
      });
    }

    const policy = effective.permissions.roles[role];
    // Strangers never inherit global ACP tool/MCP grants so group-level configs cannot escalate them.
    const allowedTools = role === 'stranger'
      ? Object.freeze([...new Set(policy.allowedTools)])
      : Object.freeze([...new Set([...effective.acp.allowedTools, ...policy.allowedTools])]);
    const allowedMcpServers = role === 'stranger'
      ? Object.freeze([...new Set(policy.allowedMcpServers)])
      : Object.freeze([...new Set([...effective.acp.allowedMcpServers, ...policy.allowedMcpServers])]);

    return Object.freeze({
      role,
      isBlocked: false,
      canTrigger: policy.canTrigger,
      canProactiveTarget: policy.canProactiveTarget,
      sandboxLevel: policy.sandboxLevel,
      allowedTools,
      allowedMcpServers,
      chatCapabilities: policy.chatCapabilities,
      userRatePerMin: policy.maxRequestsPerMin ?? effective.permissions.rateLimit.userPerMinute,
      groupRatePerMin: effective.permissions.rateLimit.groupPerMinute,
      adminExempt: effective.permissions.rateLimit.adminExempt,
    });
  }

  checkTrigger(
    actor: ActorIdentity,
    triggerMode: Exclude<TriggerMode, 'none'>,
    now = Date.now(),
  ): TriggerCheckResult {
    const permissions = this.resolvePermissions(actor);

    if (permissions.isBlocked) {
      this.audit.record({
        kind: 'trigger',
        scopeId: actor.scopeId,
        userId: actor.userId,
        role: permissions.role,
        action: triggerMode,
        allowed: false,
        reason: 'legacy_blocked',
      });
      return { allowed: false, reason: 'legacy_blocked', permissions };
    }

    if (!permissions.canTrigger) {
      this.audit.record({
        kind: 'trigger',
        scopeId: actor.scopeId,
        userId: actor.userId,
        role: permissions.role,
        action: triggerMode,
        allowed: false,
        reason: 'role_cannot_trigger',
      });
      return { allowed: false, reason: 'role_cannot_trigger', permissions };
    }

    if (triggerMode !== 'explicit' && !permissions.canProactiveTarget) {
      this.audit.record({
        kind: 'trigger',
        scopeId: actor.scopeId,
        userId: actor.userId,
        role: permissions.role,
        action: triggerMode,
        allowed: false,
        reason: 'proactive_target_disabled',
      });
      return { allowed: false, reason: 'proactive_target_disabled', permissions };
    }

    if (permissions.adminExempt && permissions.role === 'admin') {
      return { allowed: true, reason: 'admin_exempt', permissions };
    }

    const userQuota = this.limiter.consume(
      `user:${actor.scopeId}:${actor.userId}`,
      permissions.userRatePerMin,
      60_000,
      now,
    );
    if (!userQuota.allowed) {
      this.audit.record({
        kind: 'rate_limit',
        scopeId: actor.scopeId,
        userId: actor.userId,
        role: permissions.role,
        action: triggerMode,
        allowed: false,
        reason: 'user_rate_limited',
        meta: { retryAfterMs: userQuota.retryAfterMs },
      });
      return {
        allowed: false,
        reason: 'user_rate_limited',
        retryAfterMs: userQuota.retryAfterMs,
        permissions,
      };
    }

    const groupQuota = this.limiter.consume(
      `group:${actor.scopeId}`,
      permissions.groupRatePerMin,
      60_000,
      now,
    );
    if (!groupQuota.allowed) {
      this.audit.record({
        kind: 'rate_limit',
        scopeId: actor.scopeId,
        userId: actor.userId,
        role: permissions.role,
        action: triggerMode,
        allowed: false,
        reason: 'group_rate_limited',
        meta: { retryAfterMs: groupQuota.retryAfterMs },
      });
      return {
        allowed: false,
        reason: 'group_rate_limited',
        retryAfterMs: groupQuota.retryAfterMs,
        permissions,
      };
    }

    return { allowed: true, reason: 'ok', permissions };
  }

  evaluateToolPermission(
    context: { readonly scopeId: string; readonly actor?: ActorIdentity },
    request: RequestPermissionRequest,
  ): PermissionDecision {
    const permissions = context.actor ? this.resolvePermissions(context.actor) : undefined;
    const mcpServer = extractMcpServerName(request);

    let decision: PermissionDecision;
    if (!permissions || permissions.isBlocked) {
      decision = denyPermissionDecision(request, permissions?.isBlocked ? 'Blocked user' : 'Missing actor');
    } else if (mcpServer === 'susuro_chat') {
      decision = permissions.canTrigger
        ? allowPermissionDecision(request, 'Builtin susuro_chat MCP (per-tool enforcement active)')
        : denyPermissionDecision(request, 'Role cannot trigger');
    } else if (mcpServer) {
      if (isMcpServerAllowed(mcpServer, permissions.allowedMcpServers)) {
        decision = allowPermissionDecision(request, `Matched allowed_mcp_servers (${mcpServer})`);
      } else {
        const fallback = evaluatePermission(request, permissions.allowedTools);
        decision = fallback.allowed
          ? fallback
          : denyPermissionDecision(request, `MCP server not allowed (${mcpServer})`);
      }
    } else {
      decision = evaluatePermission(request, permissions.allowedTools);
    }

    this.audit.record({
      kind: 'tool_permission',
      scopeId: context.scopeId,
      userId: context.actor?.userId,
      role: permissions?.role,
      action: request.toolCall.title ?? request.toolCall.kind ?? 'unknown_tool',
      allowed: decision.allowed,
      reason: decision.reason,
      meta: {
        toolCallId: request.toolCall.toolCallId,
        kind: request.toolCall.kind ?? undefined,
        ...(mcpServer ? { mcpServer } : {}),
      },
    });

    return decision;
  }
}
