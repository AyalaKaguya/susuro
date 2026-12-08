import path from 'node:path';
import { Inject, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ScheduledTaskStore } from './scheduled-task-store.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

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
        const task = this.store?.schedule({ ...input, scopeId, userId, expiresAt: input.dueAt + 15 * 60_000 });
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

  list() { return { tasks: this.store?.list() ?? [] }; }

  cancel(id: string) {
    const task = this.store?.cancel(id);
    if (!task) throw new NotFoundException('找不到可以取消的任务');
    this.emit(id, '已取消定时任务');
    return task;
  }

  private emit(taskId: string, summary: string): void {
    this.runtime.emitScheduledTaskEvent(summary, { taskId });
  }

  private agentEnabled(scopeId: string): boolean {
    if (!/^[1-9]\d*$/u.test(scopeId)) return false;
    const group = Number(scopeId);
    const { firewall, readOnly } = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    return this.runtime.configService.get().qq.groupIds.includes(group)
      && !firewall.blockedGroups.includes(group)
      && (firewall.allowedGroups.length === 0 || firewall.allowedGroups.includes(group))
      && !readOnly && firewall.enabled && firewall.inboundEnabled && firewall.outboundEnabled
      && firewall.scheduledTaskAgentEnabled;
  }

  private canAct(scopeId: string, userId: number): boolean {
    const { firewall } = this.runtime.configService.getEffectiveGroupConfig(scopeId);
    return !firewall.blockedGroups.includes(Number(scopeId))
      && !firewall.blockedUsers.includes(userId)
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
