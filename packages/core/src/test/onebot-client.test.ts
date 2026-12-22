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

test('QQ custom faces use a single targeted native frame, with no fallback on missing confirmation', { timeout: 4000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = new OneBotClient({
    url: `ws://127.0.0.1:` + address.port + '/', botId: 1,
    groupIds: [2, 3], readOnlyGroupIds: [3], highPrivilegeIds: [], privateEnabled: true,
    reconnectMs: 250, actionTimeoutMs: 1000, pokeAction: 'send_poke',
  });
  t.after(async () => {
    await client.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const frames: unknown[] = [];
  server.on('connection', socket => socket.on('message', raw => {
    const { action, params, echo } = JSON.parse(raw.toString());
    frames.push({ action, params });
    const data = action === 'fetch_custom_face_detail' ? [{ emoji_id: 'abc' }]
      : action === 'add_custom_face' ? { emoji_id: 'abc' }
      : action === 'send_custom_face' && params.emoji_id === 'abc' ? { message_id: params.user_id ? 43 : 42 }
      : null;
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo, data }));
  }));
  const connected = once(client, 'connection');
  client.start();
  assert.equal((await connected)[0]?.state, 'open');
  assert.deepEqual(await client.query('fetch_custom_face_detail', { count: 100 }), [{ emoji_id: 'abc' }]);
  assert.equal(await client.addCustomFace(Buffer.from('sample')), 'abc');
  assert.equal(await client.modifyCustomFace('abc', '挥手'), true);
  assert.equal(await client.deleteCustomFace('abc'), true);
  assert.deepEqual(frames, [
    { action: 'fetch_custom_face_detail', params: { count: 100 } },
    { action: 'add_custom_face', params: { file: 'base64://c2FtcGxl' } },
    { action: 'modify_custom_face', params: { emoji_id: 'abc', desc: '挥手' } },
    { action: 'delete_custom_face', params: { emoji_id: 'abc' } },
  ]);
  frames.length = 0;
  const group = { action: 'send_custom_face', params: { group_id: 2, emoji_id: 'abc' } } as const;
  const dm = { action: 'send_custom_face', params: { user_id: 5, emoji_id: 'abc' } } as const;
  await assert.rejects(client.send('3', { action: group.action, params: { group_id: 3, emoji_id: 'abc' } }));
  await assert.rejects(client.send('private:6', dm));
  await assert.rejects(client.send('private:2', group));
  await assert.rejects(client.send('2', dm));
  for (const extra of [{ message: [] }, { user_id: 5 }, { reply: 5 }, { emoji_id: ['abc'] }, { emoji_id: '' }]) {
    await assert.rejects(client.send('2', { ...group, params: { ...group.params, ...extra } } as QQAction));
  }
  assert.equal((await client.send('2', group)).messageId, '42');
  assert.equal((await client.send('private:5', dm)).messageId, '43');
  const recall = { action: 'delete_msg', params: { message_id: 42 } } as const;
  await assert.rejects(client.send('private:5', recall));
  assert.equal((await client.send('2', recall)).outcome, 'confirmed');
  const unconfirmed = { action: group.action, params: { group_id: 2, emoji_id: 'no_ack' } };
  assert.equal((await client.send('2', unconfirmed)).outcome, 'unknown');
  assert.deepEqual(frames, [group, dm, recall, unconfirmed]);
});
