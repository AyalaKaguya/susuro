import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { parseMessageContent, type QQInbound } from '@susuro/core';
import { BrowserController } from '../controllers/browser.controller.js';
import { SocialMediaController } from '../controllers/social-media.controller.js';
import { FirewallConsoleService } from './firewall-console.service.js';
import { MemoryLabService } from './memory-lab.service.js';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

async function fixture(t: TestContext, extra = '') {
  const dir = await mkdtemp(path.join(tmpdir(), 'susuro-social-config-'));
  const file = path.join(dir, 'susuro.toml');
  await writeFile(file, '[qq]\nurl = "ws://127.0.0.1:3001"\nbot_id = 12345\ngroup_ids = [11111, 22222]\nprivate_enabled = true\n' + extra);
  const previous = process.env.SUSURO_ROOT;
  process.env.SUSURO_ROOT = dir;
  let runtime = new SusuroRuntimeService();
  let memory: MemoryLabService | undefined;
  t.after(async () => {
    await memory?.onModuleDestroy();
    await runtime.onModuleDestroy();
    if (previous === undefined) delete process.env.SUSURO_ROOT;
    else process.env.SUSURO_ROOT = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    file, runtime,
    async restart() {
      await runtime.onModuleDestroy();
      runtime = new SusuroRuntimeService();
      return runtime;
    },
    async startMemory() {
      memory = new MemoryLabService(runtime);
      await memory.onModuleInit();
      return memory;
    },
  };
}

test('legacy scopes migrate into independent browser and firewall policies, including private defaults', async t => {
  const app = await fixture(t, `
[social_media]
enabled = true
enabled_scopes = ["11111", "private:123"]
browser_enabled = true
browser_allowed_scopes = ["22222"]
`);
  let { runtime } = app;
  const api = new SocialMediaController(runtime);
  const browser = new BrowserController(runtime);
  const fw = new FirewallConsoleService(runtime);
  const old = (await runtime.readRawToml()).parsed;
  assert.equal(api.list('11111').enabled, true);
  assert.equal(api.list('22222').enabled, false);
  assert.equal(runtime.bridge.social!.enabled('private:123'), true);
  assert.equal(runtime.bridge.social!.enabled('private:456'), false);
  assert.equal(runtime.bridge.browser!.enabled('11111'), false);
  assert.equal(runtime.bridge.browser!.enabled('22222'), browser.list().available);
  assert.ok(!('browser_enabled' in api.list().config));
  assert.ok(!('enabled_scopes' in api.list().config));
  const config = structuredClone(api.list().config);
  config.platforms.bilibili = 'identify';
  const saved = await api.update(config);
  await assert.rejects(api.update({ ...saved, concurrency: 0 }), BadRequestException);
  await assert.rejects(api.update({ ...saved, browser_enabled: false }), BadRequestException);
  await browser.update({ enabled: true, allowed_scopes: ['11111', 'private:*'] });
  await fw.updateFirewallScope('private', { social_media_enabled: true });
  await fw.updateFirewallScope('private:123', { social_media_enabled: false });
  await runtime.writeAndReloadStructured(old, true);
  const toml = await readFile(app.file, 'utf8');
  assert.doesNotMatch(toml, /enabled_scopes|browser_enabled|browser_allowed_scopes/u);
  assert.match(toml, /\[browser\]/u);
  runtime = await app.restart();
  const after = new SocialMediaController(runtime);
  assert.deepEqual(after.list().config, saved);
  assert.equal(runtime.bridge.social!.enabled('private:123'), false);
  assert.equal(runtime.bridge.social!.enabled('private:456'), true);
  assert.equal(runtime.bridge.browser!.enabled('22222'), false);
  assert.deepEqual(new BrowserController(runtime).list().config.allowed_scopes, ['11111', 'private:*']);
  const { records } = await after.read({ scope: '11111', url: 'https://b23.tv/test' });
  assert.equal(records[0]?.status, 'identified');
  assert.equal(after.list('22222').records.length, 0);
  await assert.rejects(after.read({ scope: '11111', messageId: '123' }), NotFoundException);
  await assert.rejects(after.read({ scope: '22222', url: 'https://b23.tv/test' }), BadRequestException);
  await after.clear({ scope: '11111', target: 'links' });
  assert.deepEqual(after.list().records, []);
});

test('firewall stage 06 plans mixed links without side effects, respects overrides and keeps browser independent', async t => {
  const { runtime } = await fixture(t);
  const api = new FirewallConsoleService(runtime);
  const pipeline = api.getFirewallScopePipeline('11111');
  assert.deepEqual(pipeline.stages.slice(4, 7).map(x => [x.order, x.stageId]), [
    [5, 'inbound_semantic'], [6, 'social_media'], [7, 'group_context'],
  ]);
  const text = '看下 https://b23.tv/abc这个，还有 https://mp.weixin.qq.com/s/example。';
  const simulate = () => api.simulateFirewallPipeline({ scopeId: '11111', text }).stages.find(x => x.stageId === 'social_media');
  assert.deepEqual(simulate()?.detail, { count: 2, platforms: ['bilibili', 'wechat'] });
  assert.equal(runtime.bridge.social!.list('11111').length, 0);
  await api.updateFirewallScope('11111', { social_media_enabled: false });
  assert.equal(simulate()?.status, 'skipped');
  assert.equal(runtime.bridge.social!.enabled('11111'), false);
  assert.equal(runtime.bridge.browser!.enabled('11111'), runtime.bridge.browser!.available);
  await api.updateFirewallScope('11111', { social_media_enabled: null });
  assert.equal(simulate()?.status, 'pass');
});

test('accepted shares feed context and memory once, exclude probes, recheck scopes and honor recalls', async t => {
  const app = await fixture(t, `
[firewall]
inbound_dedup_window_ms = 0
block_inbound_forward = true
[social_media.platforms]
bilibili = "prefetch"
wechat = "manual"
[groups.22222.firewall]
social_media_enabled = false
`);
  const runtime = app.runtime;
  const memory = await app.startMemory();
  const social = runtime.bridge.social!;
  const calls: string[] = [];
  // Replace the public reader only. Use the real OneBot event, firewall, queue, cache and memory store.
  t.mock.method(social as unknown as { readPage(url: string): Promise<unknown> }, 'readPage', async (url: string) => {
    calls.push(url);
    if (url.includes('restricted')) return { url, status: 'restricted', reason: '验证页' };
    return { url, status: 'ready', title: '链接样本', author: '外部作者', content: '文章原文，仅作背景' };
  });
  runtime.bridge.start();
  const scope = '11111';
  function incoming(messageId: string, text: string, override: Partial<QQInbound> = {}) {
    const msg: QQInbound = {
      ...parseMessageContent(text, 12345), userId: 654321, botId: 12345, groupId: scope,
      kind: 'message', messageId, ts: Date.now(), trust: 'NORMAL', ...override,
    };
    runtime.onebot.emit('inbound', msg);
    return msg;
  }
  const wx = 'https://mp.weixin.qq.com/s/article';
  const bili = 'https://b23.tv/public';
  const text = '先看 ' + bili + '，然后读 ' + wx + '。';
  incoming('50', text, { hasForward: true });
  incoming('51', text, { groupId: '22222' });
  assert.equal(calls.length, 0);
  const message = incoming('52', text);
  await social.waitForCurrent(scope, ['52'], 1000);
  assert.deepEqual(calls, [bili]);
  const link = social.list(scope, '52').find(row => row.platform === 'wechat')!;
  await social.read(scope, link.linkRef);
  await social.read(scope, link.linkRef, true);
  await social.probe(scope, 'https://b23.tv/debug');
  incoming('53', '再看 ' + bili);
  incoming('54', 'https://b23.tv/restricted');
  await social.waitForCurrent(scope, ['53', '54'], 1000);
  await memory.flushPendingIngests(scope);
  const rows = () => memory.getScopeMessages(scope, { limit: 50 }).messages.filter(row => row.msg_id.startsWith('social:'));
  assert.equal(rows().length, 3);
  assert.equal(rows().filter(row => row.reply_to === '52').length, 2);
  assert.equal(rows().filter(row => row.reply_to === '53').length, 1);
  assert.ok(rows().every(row => row.content.includes('文章原文') && row.content.includes('外部作者')));
  assert.equal(social.list(scope, '53')[0]?.cached, true);
  const fw = new FirewallConsoleService(runtime);
  incoming('55', wx);
  const later = social.list(scope, '55')[0]!;
  await fw.updateFirewallScope(scope, { memory_ingest_enabled: false });
  await social.read(scope, later.linkRef);
  incoming('56', 'https://b23.tv/other');
  await social.waitForCurrent(scope, ['56'], 1000);
  assert.equal(rows().length, 3);
  runtime.onebot.emit('inbound', { ...message, kind: 'recall' });
  assert.ok(rows().filter(row => row.reply_to === '52').every(row => row.content === '[分享已撤回]'));
  assert.equal(social.list(scope, '52').length, 0);
  await runtime.bridge.stop();
});
