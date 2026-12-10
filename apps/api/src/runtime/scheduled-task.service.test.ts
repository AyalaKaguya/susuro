import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ConfigService, type ScheduledTaskHooks, type ScheduledTaskWake } from '@susuro/core';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { readFileSync } from 'node:fs';
import { ScheduledTaskService } from './scheduled-task.service.js';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

test('explicit user reminders are delivered when due without a memory service', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'susuro-reminder-service-'));
  const scopeId = '100000001';
  const userId = 20001;
  let hooks: ScheduledTaskHooks | undefined;
  let connected = false;
  const wakes: ScheduledTaskWake[] = [];
  const firewall = {
    enabled: true, inboundEnabled: true, outboundEnabled: true, scheduledTaskAgentEnabled: true,
    blockedGroups: [], allowedGroups: [], blockedUsers: [],
  };
  const runtime = {
    rootDir,
    bridge: {
      setScheduledTaskHooks(value?: ScheduledTaskHooks) { hooks = value; },
      async wakeScheduledTask(event: ScheduledTaskWake, canDeliver: () => boolean) {
        assert.equal(canDeliver(), true);
        wakes.push(event);
        return 'sent';
      },
    },
    configService: {
      get: () => ({ qq: { groupIds: [Number(scopeId)], privateEnabled: true } }),
      getEffectiveGroupConfig: () => ({ firewall, readOnly: false }),
    },
    permission: { resolveRole: () => 'member', isBlocked: () => false },
    isOneBotConnected: () => connected,
    emitScheduledTaskEvent: () => {},
  } as unknown as SusuroRuntimeService;
  const service = new ScheduledTaskService(runtime);
  try {
    service.onModuleInit();
    assert.ok(hooks?.enabled(scopeId));
    const created = await hooks!.schedule(scopeId, userId, { title: '开会', dueAt: Date.now() + 30 });
    assert.ok(created);
    await delay(50);
    connected = true;
    (service as unknown as { tick(): void }).tick();
    await delay(30);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0]?.title, '开会');
    assert.equal(service.list().tasks[0]?.status, 'sent');
  } finally {
    await service.onModuleDestroy();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('service supports private scopes, quotas, settings mutations, and terminal removal', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'susuro-sched-settings-'));
  const tomlPath = path.join(rootDir, 'susuro.toml');
  writeFileSync(tomlPath, `
[qq]
private_enabled = true

[firewall]
scheduled_task_agent_enabled = false
`, 'utf8');

  const configService = new ConfigService({
    baseDir: rootDir,
    configPath: tomlPath,
    env: {
      ONEBOT_URL: 'ws://127.0.0.1:3001/',
      QQ_BOT_ID: '100000005',
      QQ_GROUP_IDS: '100000001',
    },
  });

  let hooks: ScheduledTaskHooks | undefined;
  const events: string[] = [];
  const runtime = {
    rootDir,
    configService,
    bridge: {
      setScheduledTaskHooks(value?: ScheduledTaskHooks) { hooks = value; },
      async wakeScheduledTask() { return 'sent'; },
    },
    permission: { resolveRole: () => 'member', isBlocked: () => false },
    isOneBotConnected: () => false,
    emitScheduledTaskEvent: (summary: string) => events.push(summary),
    async mutateToml(mutator: (current: Record<string, unknown>) => Record<string, unknown>) {
      const cur = parseToml(readFileSync(tomlPath, 'utf8')) as Record<string, unknown>;
      const next = mutator(cur);
      writeFileSync(tomlPath, `${stringifyToml(next)}\n`, 'utf8');
      const reloaded = configService.reload();
      if (!reloaded.ok) throw reloaded.error;
    },
  } as unknown as SusuroRuntimeService;

  const service = new ScheduledTaskService(runtime);
  try {
    service.onModuleInit();
    assert.equal(hooks?.enabled('private:20001'), false);
    assert.equal(service.getSettings().globalEnabled, false);

    // Enable globally -> immediately enables group and private
    const updated = await service.updateSettings({ scopeId: 'global', enabled: true });
    assert.equal(updated.globalEnabled, true);
    assert.equal(hooks?.enabled('private:20001'), true);
    assert.equal(hooks?.enabled('100000001'), true);

    // Disable private specifically via override, then restore inherit
    await service.updateSettings({ scopeId: 'private', enabled: false });
    assert.equal(hooks?.enabled('private:20001'), false);
    assert.equal(hooks?.enabled('100000001'), true);
    await service.updateSettings({ scopeId: 'private', enabled: null });
    assert.equal(hooks?.enabled('private:20001'), true);

    // Enforce member recurring task cap (max 5 recurring)
    const privScope = 'private:20001';
    for (let i = 0; i < 5; i += 1) {
      const created = await hooks!.schedule(privScope, 20001, {
        title: `周期 ${i + 1}`,
        dueAt: Date.now() + 60_000,
        cronExpr: '*/5 * * * *',
        mode: 'agent_turn',
      });
      assert.ok(created);
    }
    const overCap = await hooks!.schedule(privScope, 20001, {
      title: '超额周期',
      dueAt: Date.now() + 60_000,
      cronExpr: '*/5 * * * *',
    });
    assert.equal(overCap, null);

    // Cancel and remove a task
    const firstId = service.list().tasks[0]!.id;
    assert.throws(() => service.remove(firstId));
    service.cancel(firstId);
    assert.deepEqual(service.remove(firstId), { deleted: true, id: firstId });
    assert.ok(events.length > 0);
  } finally {
    await service.onModuleDestroy();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
