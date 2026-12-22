import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { PermissionsController } from '../controllers/permissions.controller.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

test('RBAC persists individual grants, survives stale configuration saves and preserves scope inheritance', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-roles-'));
  const file = path.join(dir, 'susuro.toml');
  await writeFile(file, `
[qq]
url = "ws://127.0.0.1:1"
bot_id = 12345
group_ids = [11111, 22222]
private_enabled = true
[permissions.roles.member.chat_capabilities]
memory_access = false
[permissions.user_roles]
"20001" = "member"
[groups."22222".permissions.roles.member.tool_groups]
history = true
`);
  const previous = process.env.SUSURO_ROOT;
  process.env.SUSURO_ROOT = dir;
  let app = new SusuroRuntimeService();
  t.after(async () => {
    await app.onModuleDestroy();
    if (previous === undefined) delete process.env.SUSURO_ROOT;
    else process.env.SUSURO_ROOT = previous;
    await rm(dir, { recursive: true, force: true });
  });
  let api = new PermissionsController(app);
  const inspect = (scopeId: string) => api.checkPermissions({ scopeId, userId: 20001 });
  const role = (scope: string) => api.getPermissions().scopes.find(s => s.id === scope)!.roles.member;
  const change = (scope: string, group: string, value: boolean | null) => api.updateToolGroup({ scope, group, role: 'member', value });
  for (let i = 0; i < 5; i++) assert.ok(inspect('private:99999').trigger.allowed, 'simulation must not consume the stranger quota');
  const before = (await app.readRawToml()).parsed;
  assert.equal(role('11111').grants.group_files, false);
  assert.equal(role('22222').grants.history, true);
  await Promise.all([change('global', 'group_files', true), change('11111', 'send_files', false),
    change('private', 'member_info', true), change('global', 'codex_web', false)]);
  assert.equal(role('11111').grants.group_files, true);
  assert.equal(role('11111').grants.memory, false);
  assert.equal(role('11111').grants.send_files, false);
  assert.equal(role('22222').grants.send_files, true);
  assert.equal(role('11111').overrides.group_files, undefined);
  assert.equal(role('global').overrides.group_files, true);
  assert.ok(inspect('11111').tools.chat.includes('list_group_files'));
  assert.ok(!inspect('11111').tools.chat.includes('send_file'));
  assert.ok(inspect('22222').tools.chat.includes('send_file'));
  assert.ok(inspect('private:20001').tools.chat.includes('get_chat_member_profile'));
  assert.ok(!inspect('11111').tools.chat.includes('get_chat_member_profile'));
  assert.equal(inspect('11111').tools.native?.web, false);
  await app.writeAndReloadStructured(before, true);
  assert.equal(role('11111').grants.send_files, false);
  assert.equal(role('global').grants.group_files, true);
  await app.onModuleDestroy();
  app = new SusuroRuntimeService();
  api = new PermissionsController(app);
  assert.equal(role('11111').grants.group_files, true);
  assert.equal(role('11111').grants.send_files, false);
  const snapshot = await readFile(file, 'utf8');
  for (const input of [
    { group: 'admin' }, { group: 'admin_tasks' }, { group: 'codex_shell' }, { group: 'made_up' },
    { role: 'new' }, { value: 'true' }, { scope: '33333' }, { scope: 'private' }, { extra: true },
  ]) {
    await assert.rejects(api.updateToolGroup({ scope: 'global', group: 'group_files', value: true, role: 'member', ...input }), BadRequestException);
  }
  assert.equal(await readFile(file, 'utf8'), snapshot);
  await change('11111', 'send_files', null);
  assert.equal(role('11111').grants.send_files, true);
  assert.equal(role('11111').overrides.send_files, undefined);
  await change('global', 'group_files', null);
  assert.equal(role('11111').grants.group_files, false);
  assert.equal(role('22222').grants.history, true);
});
