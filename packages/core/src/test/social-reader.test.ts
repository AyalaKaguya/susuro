import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fetchPublicResource } from '../infra/web/transport.js';
import { readPublicPage } from '../social/reader.js';

const defaults = { maxChars: 300, signal: new AbortController().signal, allowed: () => true };

function mockPages(t: TestContext, ...pages: { body?: string | Buffer; status?: number; headers?: IncomingHttpHeaders }[]) {
  const calls: Array<{ url: URL; options: https.RequestOptions }> = [];
  t.mock.method(https, 'get', (url: URL, options: https.RequestOptions, respond: (res: Readable) => void) => {
    calls.push({ url, options });
    const page = pages.shift();
    assert.ok(page, 'unexpected HTTP request');
    respond(Object.assign(Readable.from([Buffer.from(page.body ?? '')]), {
      headers: { 'content-type': 'text/html; charset=utf-8', ...page.headers }, statusCode: page.status ?? 200,
    }));
    return new EventEmitter();
  });
  return calls;
}

test('a Bilibili short link resolves to video metadata without inventing content from recommendations', async t => {
  const target = 'https://www.bilibili.com/video/BV18iJv6PEat/?p=2&t=50&share_source=qq';
  const videoData = {
    title: '短片', owner: { name: '片场' }, duration: 120, desc: '视频简介',
    pages: [{ part: '上篇' }, { part: '下篇' }],
  };
  const calls = mockPages(t, { status: 302, headers: { location: target } }, {
    headers: { 'content-encoding': 'gzip' },
    body: gzipSync('<script>window.__INITIAL_STATE__=' + JSON.stringify({ videoData }) +
      ';(function(){throw new Error()})();</script><p>推荐的视频</p>'),
  });
  const result = await readPublicPage('https://b23.tv/sample', defaults);
  assert.deepEqual(result, {
    url: 'https://www.bilibili.com/video/BV18iJv6PEat/?p=2&t=50', status: 'ready',
    title: '短片', author: '片场', description: '视频简介', duration: 120, parts: ['上篇', '下篇'],
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.url.href, target);
});

test('invalid short links and metadata-only pages have no article body', async t => {
  mockPages(t,
    { body: '{"code":-404}', headers: { 'content-type': 'application/json' } },
    { body: '<meta property="og:title" content="短片"><meta property="og:description" content="摘要"><p>推荐内容</p>' },
  );
  assert.equal((await readPublicPage('https://b23.tv/expired', defaults)).status, 'failed');
  const video = await readPublicPage('https://www.bilibili.com/video/av1234/', defaults);
  assert.equal(video.status, 'ready');
  assert.equal(video.title, '短片');
  assert.equal(video.content, undefined);
});

test('WeChat reads just the article and keeps verification pages out of the result', async t => {
  const url = 'https://mp.weixin.qq.com/s/example';
  const calls = mockPages(t,
    { body: '<h1 id="activity-name">标题</h1><b id="js_name">公众号</b><div id="js_content"><p>段落一</p><p>段落二</p><script>恶意脚本</script></div><p>推荐</p>' },
    { body: '<div>环境异常，请完成验证</div>' },
    { status: 302, headers: { location: '/mp/wappoc_appmsgcaptcha?token=unused' } },
  );
  const result = await readPublicPage(url + '?scene=123', defaults);
  assert.equal(result.url, url);
  assert.equal(result.content, '段落一\n段落二');
  assert.equal(result.author, '公众号');
  assert.equal(result.title, '标题');
  for (let i = 0; i < 2; i++) {
    const blocked = await readPublicPage(url, defaults);
    assert.equal(blocked.status, 'restricted');
    assert.equal(blocked.url, url);
    assert.equal(blocked.content, undefined);
  }
  assert.equal(calls.length, 3);
});

test('public reader reauthorizes every redirected URL and limits extracted text', async t => {
  const url = 'https://news.example/articles';
  const calls = mockPages(t,
    { status: 302, headers: { location: 'https://other.example/article' } },
    { status: 301, headers: { location: 'https://127.0.0.1' } },
    { status: 301, headers: { location: '/articles' } },
    { body: '<nav>导航</nav><article>欢迎<span hidden>hidden</span><p>阅读 &amp; 分享</p><script>script</script></article>' },
  );
  assert.equal((await readPublicPage(url, { ...defaults, allowed: u => u.hostname === 'news.example' })).status, 'restricted');
  assert.equal((await readPublicPage(url, defaults)).status, 'failed');
  assert.equal((await readPublicPage(url, defaults)).status, 'failed');
  assert.equal((await readPublicPage(url, { ...defaults, maxChars: 4 })).content, '欢迎阅读');
  assert.equal(calls.length, 4);
});

test('platform redirects cannot delegate to another platform or include private URL parameters', async t => {
  const calls = mockPages(t,
    { status: 302, headers: { location: 'https://unrelated.example/' } },
    { status: 302, headers: { location: '/article?token=private' } },
  );
  const offsite = await readPublicPage('https://b23.tv/short', defaults);
  assert.equal(offsite.status, 'restricted');
  assert.equal(offsite.url, 'https://b23.tv/short');
  const sensitive = await readPublicPage('https://news.example/', defaults);
  assert.equal(sensitive.status, 'failed');
  assert.doesNotMatch(JSON.stringify(sensitive), /token=private/u);
  assert.equal(calls.length, 2);
});

test('public transport blocks non-public/credentialed URLs, strips caller credentials and pins checked DNS answers', async t => {
  const calls = mockPages(t, { body: 'ok' });
  const options = { signal: defaults.signal, maxBytes: 500, headers: {
    authorization: 'secret', cookie: 'secret', Host: 'other.example', 'accept-language': 'zh',
  } };
  for (const target of [
    'https://[::1]/', 'https://[::ffff:7f00:1]/', 'https://127.1', 'https://localhost/', 'https://something.local/',
    'https://user:password@www.example.com/', 'https://www.example.com:8080/', 'http://www.example.com/', 'file:///tmp/foo',
  ]) {
    await assert.rejects(fetchPublicResource(new URL(target), options), /公网/u);
  }
  await fetchPublicResource(new URL('https://news.example'), options);
  assert.equal(calls.length, 1);
  const request = calls[0]!.options;
  assert.equal(request.agent, false);
  const headers = request.headers as Record<string, string>;
  assert.equal(headers['accept-language'], 'zh');
  assert.doesNotMatch(JSON.stringify(headers), /secret|other\.example/u);
  const lookup: LookupFunction = request.lookup!;
  const addresses = [{ address: '93.184.216.34', family: 4 }];
  t.mock.method(dns, 'lookup', (_host: string, opts: dns.LookupOptions, cb: (err: null, addresses: dns.LookupAddress[]) => void) => {
    assert.equal(opts.all, true);
    cb(null, addresses);
  });
  lookup('news.example', { all: true }, (err, results) => {
    assert.ifError(err);
    assert.deepEqual(results, addresses);
  });
  for (const address of ['::ffff:192.168.1.1', '::1', 'fd00::1', 'fe80::1', '10.22.1.3', '169.254.169.254', '100.80.1.1']) {
    addresses[1] = { address, family: address.includes(':') ? 6 : 4 };
    lookup('news.example', {}, error => assert.match(error?.message ?? '', /公网/u));
  }
});

test('public requests cap compressed and decoded bytes and honor cancellation', async t => {
  const compressed = gzipSync('a'.repeat(2000));
  const calls = mockPages(t, { body: 'a'.repeat(101) }, { body: compressed, headers: { 'content-encoding': 'gzip' } });
  const url = new URL('https://www.example.com/');
  const options = { signal: defaults.signal, maxBytes: 100 };
  await assert.rejects(fetchPublicResource(url, options), /上限/u);
  await assert.rejects(fetchPublicResource(url, options), { code: 'ERR_BUFFER_TOO_LARGE' });
  await assert.rejects(fetchPublicResource(url, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 2);
});
