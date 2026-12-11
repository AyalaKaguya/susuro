import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { OneBotClient, type QQAction } from '../onebot/client.js';

test('OneBot allows deleting an owned message only within its private conversation', { timeout: 4000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let client: OneBotClient | undefined;
  t.after(async () => {
    await client?.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const sentActions: string[] = [];
  const messageId = 42;
  server.on('connection', socket => {
    socket.on('message', raw => {
      const { action, echo } = JSON.parse(raw.toString()) as { action: string; echo: string };
      sentActions.push(action);
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo, data: { message_id: messageId } }));
    });
  });
  client = new OneBotClient({
    url: `ws://127.0.0.1:${address.port}/`, botId: 1,
    groupIds: [], readOnlyGroupIds: [], highPrivilegeIds: [], privateEnabled: true,
    reconnectMs: 250, actionTimeoutMs: 1000, pokeAction: 'send_poke',
  });
  const connected = once(client, 'connection');
  client.start();
  assert.equal((await connected)[0]?.state, 'open');

  const peer = 2;
  const scope = `private:${peer}`;
  const otherScope = `private:${peer + 1}`;
  const send: QQAction = {
    action: 'send_private_msg', params: { user_id: peer, message: [{ type: 'text', data: { text: 'test' } }] },
  };
  const recall: QQAction = { action: 'delete_msg', params: { message_id: messageId } };
  assert.equal((await client.send(scope, send)).outcome, 'confirmed');
  await assert.rejects(client.send(otherScope, send), /private conversation is unavailable/u);
  await assert.rejects(client.send(otherScope, recall), /same conversation/u);
  assert.equal((await client.send(scope, {
    action: 'set_msg_emoji_like', params: { message_id: messageId, emoji_id: '481' },
  })).outcome, 'confirmed');
  assert.equal((await client.send(scope, recall)).outcome, 'confirmed');
  await assert.rejects(client.send(scope, recall), /same conversation/u);
  assert.deepEqual(sentActions, ['send_private_msg', 'set_msg_emoji_like', 'delete_msg']);
});

test('group file listings can arrive after the ordinary OneBot action timeout', { timeout: 4000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let client: OneBotClient | undefined;
  t.after(async () => {
    await client?.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  server.on('connection', socket => {
    socket.on('message', raw => {
      const { echo } = JSON.parse(raw.toString()) as { echo: string };
      setTimeout(() => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo, data: { files: [], folders: [] } }));
      }, 100);
    });
  });
  client = new OneBotClient({
    url: `ws://127.0.0.1:${address.port}/`, botId: 1,
    groupIds: [2], readOnlyGroupIds: [], highPrivilegeIds: [], privateEnabled: true,
    reconnectMs: 250, actionTimeoutMs: 30, pokeAction: 'send_poke',
  });
  const connected = once(client, 'connection');
  client.start();
  assert.equal((await connected)[0]?.state, 'open');
  const signal = AbortSignal.timeout(1500);
  const [status, root, folder] = await Promise.all([
    client.query('get_group_info', { group_id: 2 }, signal),
    client.query('get_group_root_files', { group_id: 2 }, signal),
    client.query('get_group_files_by_folder', { group_id: 2, folder_id: 'folder' }, signal),
  ]);
  assert.equal(status, undefined);
  assert.deepEqual(root, { files: [], folders: [] });
  assert.deepEqual(folder, root);
});
