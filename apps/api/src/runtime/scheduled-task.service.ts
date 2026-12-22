import path from 'node:path';
import { BadRequestException, Inject, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ScheduledTaskScopeSetting, ScheduledTaskSettingsResponse, ScheduledTasksResponse } from '@susuro/contracts';
import { parseScheduledScope } from '@susuro/core';
import { ScheduledTaskStore } from './scheduled-task-store.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const MEMBER_MAX_ACTIVE_TASKS = 10;
const MEMBER_MAX_RECURRING_TASKS = 5;
const ADMIN_MAX_ACTIVE_TASKS = 30;
const ADMIN_MAX_RECURRING_TASKS = 15;

@Injectable()
export class ScheduledTaskService implements OnModuleInit, OnModuleDestroy {
  private store?: ScheduledTaskStore;
  private timer?: ReturnType<typeof setInterval>;
  private delivering = false;
  private deliveryPromise?: Promise<void>;
  private closing = false;

  constructor(@Inject(SusuroRuntimeService) private readonly runtime: SusuroRuntimeService) {}

  onModuleInit(): void {
    this.closing = false;
    this.store = new ScheduledTaskStore(path.join(this.runtime.rootDir, '.run', 'scheduled-tasks.sqlite'));
    this.store.recoverInterrupted();
    this.store.pruneTerminal();
    this.runtime.bridge.setScheduledTaskHooks({
      enabled: scopeId => this.agentEnabled(scopeId),
      list: (scopeId, userId) => this.canAct(scopeId, userId) ? this.store?.list(scopeId, userId) ?? [] : [],
      schedule: (scopeId, userId, input) => {
        if (!this.agentEnabled(scopeId) || !this.canAct(scopeId, userId)) return null;
        if (input.id === undefined && this.store) {
          const role = this.runtime.permission.resolveRole({ scopeId, userId });
          const maxTotal = role === 'admin' ? ADMIN_MAX_ACTIVE_TASKS : MEMBER_MAX_ACTIVE_TASKS;
          const maxRecurring = role === 'admin' ? ADMIN_MAX_RECURRING_TASKS : MEMBER_MAX_RECURRING_TASKS;
          const counts = this.store.countActive(scopeId, userId);
          if (counts.total >= maxTotal || (input.cronExpr && counts.recurring >= maxRecurring)) {
            return null;
          }
        }
        const windowMs = (input.cronExpr || input.mode === 'agent_turn' ? 30 : 15) * 60_000;
        const task = this.store?.schedule({ ...input, scopeId, userId, expiresAt: input.dueAt + windowMs });
        if (task) this.emit(task.id, '已设置定时任务');
        return task ?? null;
      },
      cancel: (scopeId, userId, id) => {
        if (!this.agentEnabled(scopeId) || !this.canAct(scopeId, userId)) return null;
        const task = this.store?.cancel(id, scopeId, userId);
        if (task) this.emit(task.id, '已取消定时任务');
        return task ?? null;
      },
      listAllInScope: scopeId => this.agentEnabled(scopeId) ? this.store?.list(scopeId) ?? [] : [],
      cancelAnyInScope: (scopeId, id) => {
        if (!this.agentEnabled(scopeId)) return null;
        const task = this.store?.cancel(id, scopeId);
        if (task) this.emit(task.id, '管理员已取消定时任务');
        return task ?? null;
      },
    });
    this.timer = setInterval(() => this.tick(), 5_000);
    this.timer.unref();
    this.tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.runtime.bridge.setScheduledTaskHooks(undefined);
    if (this.deliveryPromise) {
      await Promise.race([
        this.deliveryPromise.catch(() => {}),
        new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3_000);
          timer.unref?.();
        }),
      ]);
    }
    const store = this.store;
    this.store = undefined;
    store?.close();
  }

  list(): ScheduledTasksResponse {
    return {
      asOf: Date.now(),
      tasks: this.store?.list() ?? [],
      settings: this.getSettings(),
    };
  }

  getSettings(): ScheduledTaskSettingsResponse {
    const cfg = this.runtime.configService.get();
    const groupsMap = cfg.groups ?? {};
    const groupIds = new Set<string>([
      ...cfg.qq.groupIds.map(id => String(id)),
      ...Object.keys(groupsMap).filter(k => /^[1-9]\d*$/u.test(k)),
    ]);

    const globalFw = cfg.firewall;
    const globalEnabled = Boolean(globalFw?.scheduledTaskAgentEnabled);
    const privateEnabled = Boolean(cfg.qq.privateEnabled);

    const scopes: ScheduledTaskScopeSetting[] = [
      {
        scopeId: 'global',
        scopeType: 'global',
        label: '全局默认',
        enabled: globalEnabled,
        hasOverride: false,
        readOnly: false,
        available: globalFw ? (globalFw.enabled && globalFw.inboundEnabled && globalFw.outboundEnabled) : true,
        ...(globalFw && (!globalFw.enabled || !globalFw.inboundEnabled || !globalFw.outboundEnabled)
          ? { unavailableReason: '全局防火墙/入站/出站总开关未开启' }
          : {}),
      },
    ];

    const privateEff = this.runtime.configService.getEffectiveGroupConfig('private:0');
    const privateOverride = groupsMap.private?.firewall?.scheduledTaskAgentEnabled;
    let privateUnavailable: string | undefined;
    if (!privateEnabled) {
      privateUnavailable = '私聊总开关 qq.private_enabled 未开启';
    } else if (!privateEff.firewall.enabled || !privateEff.firewall.inboundEnabled || !privateEff.firewall.outboundEnabled) {
      privateUnavailable = '私聊防火墙/入站/出站未开启';
    } else if (!(privateEff.firewall.allowPrivate ?? true)) {
      privateUnavailable = '防火墙 allow_private 已关闭';
    }
    scopes.push({
      scopeId: 'private',
      scopeType: 'private',
      label: '私聊默认',
      enabled: Boolean(privateEff.firewall.scheduledTaskAgentEnabled),
      hasOverride: privateOverride !== undefined,
      readOnly: Boolean(privateEff.readOnly),
      available: !privateUnavailable,
      ...(privateUnavailable ? { unavailableReason: privateUnavailable } : {}),
    });

    for (const id of groupIds) {
      const groupNum = Number(id);
      const eff = this.runtime.configService.getEffectiveGroupConfig(id);
      const overrideVal = groupsMap[id]?.firewall?.scheduledTaskAgentEnabled;
      const rosterName = this.runtime.awareness?.roster?.getRoster?.(id)?.groupName;
      let unavailableReason: string | undefined;
      if (!cfg.qq.groupIds.includes(groupNum)) {
        unavailableReason = '不在受管群列表 qq.group_ids 中';
      } else if (eff.readOnly) {
        unavailableReason = '群聊处于只读模式';
      } else if (!eff.firewall.enabled || !eff.firewall.inboundEnabled || !eff.firewall.outboundEnabled) {
        unavailableReason = '群防火墙/入站/出站未开启';
      } else if ((eff.firewall.blockedGroups ?? []).includes(groupNum)) {
        unavailableReason = '群聊被防火墙屏蔽';
      } else if ((eff.firewall.allowedGroups ?? []).length > 0 && !eff.firewall.allowedGroups.includes(groupNum)) {
        unavailableReason = '不在防火墙 allowed_groups 白名单内';
      }
      scopes.push({
        scopeId: id,
        scopeType: 'group',
        label: rosterName ? `${rosterName} (${id})` : `群 ${id}`,
        enabled: Boolean(eff.firewall.scheduledTaskAgentEnabled),
        hasOverride: overrideVal !== undefined,
        readOnly: Boolean(eff.readOnly),
        available: !unavailableReason,
        ...(unavailableReason ? { unavailableReason } : {}),
      });
    }

    return {
      asOf: Date.now(),
      globalEnabled,
      privateEnabled,
      scopes,
    };
  }

  async updateSettings(body: unknown): Promise<ScheduledTaskSettingsResponse> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('请求体必须是 JSON 对象');
    }
    const { scopeId, enabled } = body as { scopeId?: unknown; enabled?: unknown };
    if (typeof scopeId !== 'string' || (scopeId !== 'global' && scopeId !== 'private' && !/^[1-9]\d*$/u.test(scopeId))) {
      throw new BadRequestException('scopeId 必须是 global、private 或有效的群号');
    }
    if (enabled !== null && typeof enabled !== 'boolean') {
      throw new BadRequestException('enabled 必须是布尔值或 null（继承全局）');
    }
    if (scopeId === 'global' && enabled === null) {
      throw new BadRequestException('全局开关不能设为继承');
    }

    await this.runtime.mutateToml(current => {
      const nextConfig = { ...current };
      if (scopeId === 'global') {
        const curFw = { ...((nextConfig.firewall as Record<string, unknown> | undefined) ?? {}) };
        curFw.scheduled_task_agent_enabled = enabled;
        nextConfig.firewall = curFw;
      } else {
        const groups = { ...((nextConfig.groups as Record<string, unknown> | undefined) ?? {}) };
        const curGroup = { ...((groups[scopeId] as Record<string, unknown> | undefined) ?? {}) };
        const curFw = { ...((curGroup.firewall as Record<string, unknown> | undefined) ?? {}) };
        if (enabled === null) {
          delete curFw.scheduled_task_agent_enabled;
        } else {
          curFw.scheduled_task_agent_enabled = enabled;
        }
        if (Object.keys(curFw).length > 0) {
          curGroup.firewall = curFw;
        } else {
          delete curGroup.firewall;
        }
        if (Object.keys(curGroup).length > 0) {
          groups[scopeId] = curGroup;
        } else {
          delete groups[scopeId];
        }
        if (Object.keys(groups).length > 0) {
          nextConfig.groups = groups;
        } else {
          delete nextConfig.groups;
        }
      }
      return nextConfig;
    });

    this.runtime.emitScheduledTaskEvent('定时任务配置已更新', { scopeId });
    return this.getSettings();
  }

  cancel(id: string) {
    const task = this.store?.cancel(id);
    if (!task) throw new NotFoundException('找不到可以取消的任务');
    this.emit(id, '已取消定时任务');
    return task;
  }

  remove(id: string): { readonly deleted: true; readonly id: string } {
    if (!this.store?.remove(id)) {
      throw new NotFoundException('找不到可删除的已完结任务（待执行或执行中任务请先取消）');
    }
    this.emit(id, '已删除定时任务记录');
    return { deleted: true, id };
  }

  private emit(taskId: string, summary: string): void {
    this.runtime.emitScheduledTaskEvent(summary, { taskId });
  }

  private agentEnabled(scopeId: string): boolean {
    const target = parseScheduledScope(scopeId);
    if (!target) return false;
    const cfg = this.runtime.configService.get();
    const { firewall, readOnly } = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    if (readOnly || !firewall.enabled || !firewall.inboundEnabled || !firewall.outboundEnabled
        || !firewall.scheduledTaskAgentEnabled) {
      return false;
    }
    if (target.kind === 'group') {
      const group = target.groupId;
      return cfg.qq.groupIds.includes(group)
        && !(firewall.blockedGroups ?? []).includes(group)
        && ((firewall.allowedGroups ?? []).length === 0 || firewall.allowedGroups.includes(group));
    }
    const userId = target.userId;
    return Boolean(cfg.qq.privateEnabled)
      && Boolean(firewall.allowPrivate ?? true)
      && !(firewall.privateBlockedUsers ?? []).includes(userId)
      && (!(firewall.privateAllowedUsers ?? []).length || firewall.privateAllowedUsers.includes(userId))
      && !(firewall.blockedUsers ?? []).includes(userId);
  }

  private canAct(scopeId: string, userId: number): boolean {
    const target = parseScheduledScope(scopeId);
    if (!target) return false;
    const { firewall } = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    if (target.kind === 'group' && (firewall.blockedGroups ?? []).includes(target.groupId)) return false;
    if (target.kind === 'private' && (target.userId !== userId || (firewall.privateBlockedUsers ?? []).includes(userId))) {
      return false;
    }
    const perms = this.runtime.permission.resolvePermissions?.({ scopeId, userId });
    if (perms) {
      return !perms.isBlocked && perms.canTrigger && perms.toolGroups.scheduled_tasks;
    }
    return !(firewall.blockedUsers ?? []).includes(userId)
      && !this.runtime.permission.isBlocked({ scopeId, userId });
  }

  private tick(): void {
    if (this.delivering || this.closing) return;
    this.delivering = true;
    const promise = this.deliver().catch(() => {
      if (!this.closing) this.runtime.emitScheduledTaskEvent('定时任务队列执行失败', {});
    }).finally(() => {
      this.delivering = false;
      if (this.deliveryPromise === promise) this.deliveryPromise = undefined;
    });
    this.deliveryPromise = promise;
  }

  private async deliver(): Promise<void> {
    const store = this.store;
    if (!store || this.closing || !this.runtime.isOneBotConnected()) return;
    for (const task of store.getReady()) {
      if (this.closing || this.store !== store) return;
      const { scopeId, userId } = task;
      const allowed = () => !this.closing && this.store === store && this.runtime.isOneBotConnected()
        && this.agentEnabled(scopeId) && this.canAct(scopeId, userId);
      if (!allowed()) continue;
      const claim = store.claim(task.id);
      if (!claim) continue;
      this.emit(task.id, '定时任务正在执行');
      try {
        const result = await this.runtime.bridge.wakeScheduledTask({
          ...claim.task,
          expiresAt: claim.task.expiresAt ?? undefined,
        }, () => allowed() && store.isClaimActive(claim));
        if (this.store !== store) return;
        store.finish(claim, result === 'unavailable' ? 'retry' : result === 'uncertain' ? 'failed' : result === 'sent' ? 'sent' : 'skipped', Date.now(), result);
      } catch {
        if (this.store !== store) return;
        store.finish(claim, 'failed');
      }
      this.emit(task.id, '任务状态已更新');
    }
  }
}
