import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { ScheduledTaskHooks, ScheduledTaskWake } from '@susuro/core';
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
      get: () => ({ qq: { groupIds: [Number(scopeId)] } }),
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
    service.onModuleDestroy();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
