import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { browserAvailable, ScopedBrowser } from '../browser/driver.js';
import type { fetchPublicResource } from '../infra/web/transport.js';

test('browser rejects invalid targets and out-of-range arguments before fetching', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-browser-'));
  const browser = new ScopedBrowser(dir, async () => { throw new Error('unexpected fetch'); });
  t.after(async () => { await browser.stop(); await rm(dir, { recursive: true, force: true }); });
  for (const url of ['http://localhost/', 'file:///tmp/example', 'https://127.0.0.1', 'https://[::1]', 'https://a:b@example.test']) {
    await assert.rejects(browser.run('1', { action: 'open', url }, t.signal), /HTTPS/u);
  }
  await assert.rejects(browser.run('1', { action: 'open', url: 'https://example.test/?token=secret' }, t.signal), /敏感/u);
  await assert.rejects(browser.run('1', { action: 'follow', index: 40 }, t.signal), /0～39/u);
  await assert.rejects(browser.run('1', { action: 'read', offset: -1 }, t.signal), /0～250000/u);
  assert.deepEqual(await readdir(dir), []);
});

test('sandboxed Chromium mediates requests, keeps per-scope history and local storage across restarts', {
  skip: !browserAvailable() && 'Chromium is not installed', timeout: 40_000,
}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-browser-'));
  const urls: string[] = [];
  const fixture: typeof fetchPublicResource = async url => {
    urls.push(url.href);
    if (url.pathname === '/jump') return { status: 302, headers: { location: '/first' }, body: Buffer.alloc(0) };
    if (url.pathname === '/denied') return { status: 302, headers: { location: 'https://127.0.0.1' }, body: Buffer.alloc(0) };
    const html = `<title>${url.pathname}</title>
      <div id="out"></div><a href="https://127.0.0.1/">local</a><a href="/second">next</a>
      <script>
      document.getElementById('out').textContent='counter='+(localStorage.count=Number(localStorage.count||0)+1);
      fetch('/post',{method:'POST'}).catch(()=>{});
      fetch('https://other.test/external').catch(()=>{});
      new WebSocket("wss://other.test/socket");
      </script><div>${'z'.repeat(8200)}</div>`;
    return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(html) };
  };
  let browser = new ScopedBrowser(dir, fixture);
  t.after(async () => { await browser.stop(); await rm(dir, { recursive: true, force: true }); });
  const open = (scope: string, page: string) => browser.run(scope, { action: 'open', url: 'https://fixture.test/' + page }, t.signal);
  await assert.rejects(open('1', 'denied'), /无法读取/u);
  const first = await open('1', 'jump');
  assert.equal(first.url, 'https://fixture.test/first');
  assert.match(first.text, /^counter=1/u);
  assert.equal(first.next_offset, 8000);
  assert.deepEqual(first.links, [{ index: 0, url: 'https://fixture.test/second', text: 'next' }]);
  assert.deepEqual(urls.map(value => new URL(value).pathname), ['/denied', '/jump', '/first']);
  await assert.rejects(browser.run('2', { action: 'read' }, t.signal), /还没有网页/u);
  await browser.stop();
  browser = new ScopedBrowser(dir, fixture);
  assert.match((await browser.run('1', { action: 'read', offset: first.next_offset }, t.signal)).text, /^z+$/u);
  const [second, back] = await Promise.all([
    browser.run('1', { action: 'follow', index: 0 }, t.signal), browser.run('1', { action: 'back' }, t.signal),
  ]);
  assert.equal(second.title, '/second');
  assert.match(second.text, /^counter=2/u);
  assert.equal(back.title, '/first');
  assert.match(back.text, /^counter=3/u);
  assert.match((await open('private:1', 'first')).text, /^counter=1/u);
  const files = await readdir(dir);
  assert.equal(files.length, 2);
  if (process.platform !== 'win32') assert.equal((await stat(path.join(dir, files[0]!))).mode & 0o777, 0o600);
  await browser.clear('1');
  await assert.rejects(browser.run('1', { action: 'read' }, t.signal), /还没有网页/u);
  assert.equal((await browser.run('private:1', { action: 'read' }, t.signal)).title, '/first');
});
