import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TomlConfigSchema } from '../infra/config/schema.js';
import { ConfigService } from '../infra/config/service.js';

test('workspace cleanup settings are global and rejected in group sandbox overrides', () => {
  const cleanup = { cleanup_enabled: false, file_retention_days: 2, cleanup_interval_days: 3 };
  const scope = String(1);
  assert.ok(TomlConfigSchema.safeParse({
    sandbox: cleanup,
    groups: { [scope]: { sandbox: { max_workspace_files: 10 } } },
  }).success);
  for (const [key, value] of Object.entries(cleanup)) {
    assert.equal(TomlConfigSchema.safeParse({ groups: { [scope]: { sandbox: { [key]: value } } } }).success, false, key);
  }
});

test('ConfigService loads susuro.toml, applies env precedence, and merges per-group overrides', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-cfg-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[acp]
preset = "codex"
reasoning_effort = "high"
allowed_tools = ["read"]

[awareness]
follow_up_window_ms = 45000
ambient_enabled = false

[groups."100000001"]
persona = "温和的技术群助理"
[groups."100000001".awareness]
ambient_enabled = true
follow_up_window_ms = 30000
`,
      'utf8',
    );

    const svc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        ONEBOT_ACCESS_TOKEN: 'super-secret-token',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '100000001,111222',
        ACP_ALLOWED_TOOLS: '',
      },
    });

    const cfg = svc.get();
    assert.equal(cfg.acp.reasoningEffort, 'high');
    // Env overrides TOML for ACP_ALLOWED_TOOLS
    assert.deepEqual(cfg.acp.allowedTools, []);
    assert.deepEqual(cfg.awareness.wakeWords, ['苏苏洛', 'susuro']);
    assert.deepEqual(cfg.awareness.personaWakeWords, []);

    const g1 = svc.getEffectiveGroupConfig('100000001');
    assert.equal(g1.persona, '温和的技术群助理');
    assert.equal(g1.awareness.ambientEnabled, true);
    assert.equal(g1.awareness.followUpWindowMs, 30_000);

    const g2 = svc.getEffectiveGroupConfig('111222');
    assert.equal(g2.awareness.ambientEnabled, false);
    assert.equal(g2.awareness.followUpWindowMs, 45_000);

    const summary = JSON.stringify(svc.getRedactedSummary());
    assert.equal(summary.includes('super-secret-token'), false);
    assert.equal(summary.includes('"hasAccessToken":true'), true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('wake-word settings trim values, inherit globally, and support empty group overrides', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-cfg-wake-'));
  try {
    const configPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(configPath, `
[awareness]
wake_words = [" 苏苏洛 ", "susuro"]
persona_wake_words = [{ word = " Debug苏苏洛 ", persona = " 先给排查步骤。 " }]

[groups."123456".awareness]
wake_words = []

[groups."654321".awareness]
persona_wake_words = []
`, 'utf8');
    const svc = new ConfigService({
      baseDir: tmpDir,
      configPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '123456,654321',
      },
    });
    const global = svc.get().awareness;
    assert.deepEqual(global.wakeWords, ['苏苏洛', 'susuro']);
    assert.deepEqual(global.personaWakeWords, [{ word: 'Debug苏苏洛', persona: '先给排查步骤。' }]);

    const first = svc.getEffectiveGroupConfig('123456').awareness;
    assert.deepEqual(first.wakeWords, []);
    assert.deepEqual(first.personaWakeWords, global.personaWakeWords);
    const second = svc.getEffectiveGroupConfig('654321').awareness;
    assert.deepEqual(second.wakeWords, global.wakeWords);
    assert.deepEqual(second.personaWakeWords, []);

    assert.equal(TomlConfigSchema.safeParse({
      awareness: {
        persona_wake_words: [
          { word: 'ＳＵＳＵＲＯ', persona: 'A' },
          { word: 'susuro', persona: 'B' },
        ],
      },
    }).success, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ConfigService reload applies valid changes and rolls back invalid TOML safely', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-cfg-reload-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[awareness]
follow_up_window_ms = 45000
`,
      'utf8',
    );

    const svc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
      },
    });

    let changedCount = 0;
    let errorCount = 0;
    svc.on('change', () => { changedCount++; });
    svc.on('error', () => { errorCount++; });

    // Valid reload
    await writeFile(
      tomlPath,
      `
[awareness]
follow_up_window_ms = 20000
`,
      'utf8',
    );
    const okRes = svc.reload();
    assert.equal(okRes.ok, true);
    assert.equal(changedCount, 1);
    assert.equal(svc.get().awareness.followUpWindowMs, 20_000);

    // Invalid reload (unknown key / bad syntax) keeps previous config
    await writeFile(
      tomlPath,
      `
[awareness]
unknown_bad_field = 123
`,
      'utf8',
    );
    const badRes = svc.reload();
    assert.equal(badRes.ok, false);
    assert.equal(errorCount, 1);
    assert.equal(svc.get().awareness.followUpWindowMs, 20_000);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('ConfigService lets susuro.toml qq admission fields take precedence over env defaults', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'susuro-cfg-qq-'));
  try {
    const tomlPath = path.join(tmpDir, 'susuro.toml');
    await writeFile(
      tomlPath,
      `
[qq]
group_ids = [100000001, 333444]
read_only_group_ids = [333444, 999999]
private_enabled = true
`,
      'utf8',
    );

    const svc = new ConfigService({
      baseDir: tmpDir,
      configPath: tomlPath,
      env: {
        ONEBOT_URL: 'ws://127.0.0.1:3001/',
        QQ_BOT_ID: '100000005',
        QQ_GROUP_IDS: '111222',
        QQ_READ_ONLY_GROUP_IDS: '111222',
        QQ_PRIVATE_ENABLED: '0',
      },
    });

    const cfg = svc.get();
    assert.deepEqual(cfg.qq.groupIds, [100000001, 333444]);
    // Stale read_only_group_ids not present in group_ids is safely filtered out
    assert.deepEqual(cfg.qq.readOnlyGroupIds, [333444]);
    assert.equal(cfg.qq.privateEnabled, true);

    // When omitted from TOML, env values continue to act as fallback
    await writeFile(tomlPath, '\n[awareness]\nambient_enabled = false\n', 'utf8');
    const reloadRes = svc.reload();
    assert.equal(reloadRes.ok, true);
    assert.deepEqual(svc.get().qq.groupIds, [111222]);
    assert.deepEqual(svc.get().qq.readOnlyGroupIds, [111222]);
    assert.equal(svc.get().qq.privateEnabled, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
