import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { evaluatePermission, type PermissionDecision } from '../../acp/policy.js';
import type { EffectiveGroupConfig, RoleName, SusuroConfig } from '../config/schema.js';
import type { TriggerMode } from '../awareness/types.js';
import { AuditLogger } from './audit.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';
import type { ActorIdentity, EffectivePermissions, TriggerCheckResult } from './types.js';

export interface ConfigProvider {
  get(): SusuroConfig;
  getEffectiveGroupConfig(scopeId: string): EffectiveGroupConfig;
}

function isBuiltinChatMcpRequest(request: RequestPermissionRequest): boolean {
  const toolCall = request.toolCall;
  const rawInput = toolCall.rawInput;
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    const server = typeof rec.server === 'string' ? rec.server.trim().toLowerCase() : '';
    const serverName = typeof rec.serverName === 'string' ? rec.serverName.trim().toLowerCase() : '';
    if (server === 'susuro_chat' || serverName === 'susuro_chat') {
      return true;
    }
  }
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim().toLowerCase() : '';
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim().toLowerCase() : '';
  return (
    title.startsWith('mcp.susuro_chat.') ||
    title.startsWith('susuro_chat') ||
    title.startsWith('mcp__susuro_chat__') ||
    name.startsWith('mcp.susuro_chat.') ||
    name.startsWith('susuro_chat') ||
    name.startsWith('mcp__susuro_chat__')
  );
}

/**
 * RBAC, rate-limiting, and dynamic ACP tool-permission gatekeeper.
 */
export class PermissionEngine {
  private readonly limiter = new SlidingWindowRateLimiter();
  readonly audit: AuditLogger;

  constructor(
    private readonly configProvider: ConfigProvider,
    auditLogger?: AuditLogger,
  ) {
    this.audit = auditLogger ?? new AuditLogger(() => {
      const cfg = this.configProvider.get().permissions;
      return { enabled: cfg.auditEnabled, auditDir: cfg.auditDir };
    });
  }

  resolveRole(actor: ActorIdentity): RoleName {
    const rootCfg = this.configProvider.get();
    const effective = this.configProvider.getEffectiveGroupConfig(actor.scopeId);
    const userKey = String(actor.userId);
    const explicit = effective.permissions.userRoles[userKey];

    if (explicit === 'blocked') return 'blocked';
    if (rootCfg.qq.highPrivilegeIds.includes(actor.userId) || explicit === 'superadmin') {
      return 'superadmin';
    }
    if (explicit) return explicit;

    if (actor.qqRole === 'owner') return 'group_owner';
    if (actor.qqRole === 'admin') return 'group_admin';
    return 'member';
  }

  resolvePermissions(actor: ActorIdentity): EffectivePermissions {
    const role = this.resolveRole(actor);
    const effective = this.configProvider.getEffectiveGroupConfig(actor.scopeId);
    const policy = effective.permissions.roles[role];

    if (role === 'blocked') {
      return Object.freeze({
        role,
        canTrigger: false,
        canProactiveTarget: false,
        sandboxLevel: 'none',
        allowedTools: Object.freeze([]),
        allowedMcpServers: Object.freeze([]),
        userRatePerMin: 0,
        groupRatePerMin: effective.permissions.rateLimit.groupPerMinute,
        superadminExempt: false,
      });
    }

    const allowedTools = Object.freeze([...new Set([...effective.acp.allowedTools, ...policy.allowedTools])]);
    const allowedMcpServers = Object.freeze([
      ...new Set([...effective.acp.allowedMcpServers, ...policy.allowedMcpServers]),
    ]);

    return Object.freeze({
      role,
      canTrigger: policy.canTrigger,
      canProactiveTarget: policy.canProactiveTarget,
      sandboxLevel: policy.sandboxLevel,
      allowedTools,
      allowedMcpServers,
      userRatePerMin: policy.maxRequestsPerMin ?? effective.permissions.rateLimit.userPerMinute,
      groupRatePerMin: effective.permissions.rateLimit.groupPerMinute,
      superadminExempt: effective.permissions.rateLimit.superadminExempt,
    });
  }

  checkTrigger(
    actor: ActorIdentity,
    triggerMode: Exclude<TriggerMode, 'none'>,
    now = Date.now(),
  ): TriggerCheckResult {
    const permissions = this.resolvePermissions(actor);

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

    if (permissions.superadminExempt && permissions.role === 'superadmin') {
      return { allowed: true, reason: 'superadmin_exempt', permissions };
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
    const isBuiltinChatMcp = permissions?.role !== 'blocked' && isBuiltinChatMcpRequest(request);
    const allowedTools = permissions ? permissions.allowedTools : [];
    const decision = isBuiltinChatMcp
      ? evaluatePermission(request, ['*'])
      : evaluatePermission(request, allowedTools);

    this.audit.record({
      kind: 'tool_permission',
      scopeId: context.scopeId,
      userId: context.actor?.userId,
      role: permissions?.role,
      action: request.toolCall.title ?? request.toolCall.kind ?? 'unknown_tool',
      allowed: decision.allowed,
      reason: isBuiltinChatMcp ? 'Builtin susuro_chat MCP' : decision.reason,
      meta: {
        toolCallId: request.toolCall.toolCallId,
        kind: request.toolCall.kind ?? undefined,
      },
    });

    return decision;
  }
}
