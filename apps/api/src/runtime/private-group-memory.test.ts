import assert from 'node:assert/strict';
import test from 'node:test';
import type { QQInbound } from '@susuro/core';
import { PrivateGroupMemory } from './private-group-memory.js';

function inbound(text: string, userId = 17): QQInbound {
  return {
    kind: 'message', groupId: `private:${userId}`, userId, botId: 1, messageId: `p-${Math.random()}`,
    segments: [{ type: 'text', data: { text } }], text, directText: text, mentionedUserIds: [],
    isAtBot: true, hasForward: false, imageCount: 0, faceIds: [], ts: Date.now(), trust: 'HIGH',
    privateSubType: 'friend',
  };
}

function fixture(options: { readonly members?: Set<string>; readonly enabled?: Set<string> } = {}) {
  const members = options.members ?? new Set(['1001:17', '1002:17']);
  const enabled = options.enabled ?? new Set(['1001', '1002']);
  const calls: string[] = [];
  const runtime: any = {
    configService: {
      get: () => ({ qq: { privateEnabled: true, groupIds: [1001, 1002] } }),
      getEffectiveGroupConfig: (scopeId: string) => ({
        firewall: {
          allowPrivate: true,
          memoryRecallEnabled: true,
          memoryPrivateRecallEnabled: enabled.has(scopeId),
          privateBlockedUsers: [], privateAllowedUsers: [], blockedUsers: [], blockedGroups: [], allowedGroups: [],
        },
      }),
    },
    permission: { resolvePermissions: () => ({ canTrigger: true, isBlocked: false, toolGroups: { memory: true } }) },
    onebot: {
      query: async (_action: string, params: { group_id: number; user_id: number }) => {
        calls.push(`${params.group_id}:${params.user_id}`);
        return members.has(`${params.group_id}:${params.user_id}`)
          ? { group_id: params.group_id, user_id: params.user_id }
          : undefined;
      },
    },
    getDirectoryGroupLabel: (scopeId: string) => scopeId === '1001' ? '酷安群' : '开发群',
  };
  const lookup = async (groupId: string, query: string, canRead: () => boolean) => {
    calls.push(`lookup:${groupId}:${query}`);
    return canRead() ? `相关历史情景：${groupId} 的 ${query}` : undefined;
  };
  return { service: new PrivateGroupMemory(runtime, lookup), calls, runtime };
}

test('private group memory asks for a source group, then remembers the selected group for follow-ups', async () => {
  const { service, calls } = fixture();
  const asking = await service.forTurn(inbound('上次群里说的纸鸢项目在哪'), new AbortController().signal);
  assert.equal(asking?.kind, 'notice');
  assert.match(asking?.text ?? '', /酷安群/u);
  assert.match(asking?.text ?? '', /开发群/u);
  asking?.onSent?.();

  const selected = await service.forTurn(inbound('2'), new AbortController().signal);
  assert.equal(selected?.kind, 'memory');
  assert.equal(selected?.groupLabel, '开发群');
  assert.ok(calls.some(call => call.startsWith('lookup:1002:')));

  const followUp = await service.forTurn(inbound('然后呢'), new AbortController().signal);
  assert.equal(followUp?.kind, 'memory');
  assert.equal(followUp?.groupLabel, '开发群');
  assert.equal(calls.filter(call => call.startsWith('lookup:1002:')).length, 2);
});

test('private group memory verifies membership and source-group authorization on every read', async () => {
  const revoked = fixture({ members: new Set(['1001:17']), enabled: new Set(['1001', '1002']) });
  const result = await revoked.service.forTurn(inbound('酷安群上次说了什么'), new AbortController().signal);
  assert.equal(result?.kind, 'memory');
  assert.equal(result?.groupLabel, '酷安群');
  assert.ok(revoked.calls.includes('1001:17'));

  const disabled = fixture({ enabled: new Set(['1001']) });
  const noSource = await disabled.service.forTurn(inbound('开发群上次说了什么'), new AbortController().signal);
  assert.equal(noSource?.kind, 'notice');
  assert.match(noSource?.text ?? '', /无法召回/u);
});

test('private group memory keeps duplicate group names distinguishable when choosing', async () => {
  const { service, runtime } = fixture();
  runtime.getDirectoryGroupLabel = () => '同名群';
  const result = await service.forTurn(inbound('群里之前说了什么'), new AbortController().signal);
  assert.equal(result?.kind, 'notice');
  assert.match(result?.text ?? '', /尾号 001/u);
  assert.match(result?.text ?? '', /尾号 002/u);
});
