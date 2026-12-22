import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse, stringify } from 'smol-toml';
import { buildSanitizedCodexConfig, inspectCodexNativeSettings, prepareCodexRuntime, updateAcpProviderApiKey, updateCodexNativeSettings } from '../acp/codex-home.js';
import { buildSusuroConfig, withAcpModelSettings } from '../infra/config/service.js';
import { AcpModelTomlSchema, GatewayModelTomlSchema, TomlConfigSchema } from '../infra/config/schema.js';
import {
  inspectGatewayModelSettings,
  resolveGatewayRoleEndpoint,
  updateGatewayProviderCredential,
} from '../infra/gateway/models.js';
import { normalizeOpenAiUrl } from '../infra/gateway/client.js';

const env = {
  ONEBOT_URL: 'ws://127.0.0.1:3001/',
  QQ_BOT_ID: '123456',
  ACP_MODEL: 'env-model',
  ACP_CODEX_REASONING_EFFORT: 'low',
};

test('global ACP skills are installed and applied as developer instructions until disabled', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-global-skills-'));
  const configPath = path.join(dir, 'susuro.toml');
  try {
    await writeFile(configPath, '[acp]\nglobal_skills = ["i-have-adhd"]\n');
    const cfg = {
      ...buildSusuroConfig({ configPath, baseDir: dir, env }).acp,
      codexSourceHome: path.join(dir, 'source'),
    };
    const runtime = await prepareCodexRuntime(cfg);
    const skillPath = path.join(runtime.home, 'skills', 'susuro-global', 'i-have-adhd', 'SKILL.md');
    assert.deepEqual(runtime.globalSkills, ['i-have-adhd']);
    assert.match(await readFile(skillPath, 'utf8'), /^name: i-have-adhd$/mu);
    const tomlPath = path.join(runtime.home, 'config.toml');
    const enabled = parse(await readFile(tomlPath, 'utf8'));
    assert.match(String(enabled.developer_instructions), /Lead with the next action/u);
    assert.equal(String(enabled.developer_instructions).includes('disable-model-invocation'), false);
    assert.equal(TomlConfigSchema.safeParse({ acp: { global_skills: ['unknown-skill'] } }).success, false);

    const cleared = await prepareCodexRuntime({ ...cfg, globalSkills: [] });
    assert.deepEqual(cleared.globalSkills, []);
    assert.equal(parse(await readFile(tomlPath, 'utf8')).developer_instructions, undefined);
    await assert.rejects(readFile(skillPath, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('model schema accepts structured Providers and rejects credential-bearing fields and URLs', () => {
  const provider = { name: 'Gateway', base_url: 'https://example.test/v1', wire_api: 'responses' };
  assert.equal(AcpModelTomlSchema.safeParse({ model_providers: { gateway: provider } }).success, true);
  for (const bad of [
    { ...provider, experimental_bearer_token: 'fixture-value' },
    { ...provider, base_url: 'https://user:fixture@example.test/v1' },
    { ...provider, base_url: 'https://example.test/v1?key=fixture' },
    { ...provider, env_key: 'ONEBOT_ACCESS_TOKEN' },
    { ...provider, wire_api: 'chat' },
  ]) {
    assert.equal(TomlConfigSchema.safeParse({ acp: { model_providers: { gateway: bad } } }).success, false);
  }
});

test('native Codex settings take precedence over legacy Susuro model fields and environment', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-model-test-'));
  const configPath = path.join(dir, 'susuro.toml');
  try {
    const settings = {
      model: 'console-model', reasoning_effort: 'high', model_provider: 'gateway',
      model_context_window: 48_000, model_auto_compact_token_limit: 32_000,
      model_providers: { gateway: { name: 'Gateway', base_url: 'https://managed.test/v1' } },
    };
    await writeFile(configPath, stringify({ acp: settings }));
    const cfg = buildSusuroConfig({ configPath, env }).acp;
    const inherited = stringify({
      model: 'source-model', model_reasoning_effort: 'low', model_provider: 'other',
      model_context_window: 64_000,
      model_providers: { other: { name: 'Inherited', base_url: 'https://inherited.test/v1' } },
    });
    const effective = parse(buildSanitizedCodexConfig(inherited, cfg)) as Record<string, unknown>;
    assert.equal(effective.model, 'source-model');
    assert.equal(effective.model_reasoning_effort, 'low');
    assert.equal(effective.model_provider, 'other');
    assert.equal(effective.model_context_window, 64_000);
    assert.equal(effective.model_auto_compact_token_limit, 32_000);
    assert.deepEqual(Object.keys(effective.model_providers as object).sort(), ['gateway', 'other']);
    const fallback = parse(buildSanitizedCodexConfig('', withAcpModelSettings(cfg, {})));
    assert.equal(fallback.model, 'env-model');
    assert.equal(fallback.model_reasoning_effort, 'low');
    assert.equal(fallback.model_provider, 'openai');
    assert.equal(fallback.model_providers, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('native max reasoning effort survives saving, reading and preparing the isolated ACP runtime', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-effort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = buildSusuroConfig({
    baseDir: dir, configPath: path.join(dir, 'susuro.toml'), env: { ...env, ACP_CODEX_SOURCE_HOME: 'source' },
  }).acp;

  await updateCodexNativeSettings(cfg, { reasoning_effort: 'max' });
  const status = await inspectCodexNativeSettings(cfg);
  assert.equal(parse(await readFile(status.sourceConfig, 'utf8')).model_reasoning_effort, 'max');
  assert.partialDeepStrictEqual(status.config, { reasoning_effort: 'max' });
  assert.equal(status.effective.reasoning_effort, 'max');
  assert.equal(status.effective.sources.reasoning_effort, 'codex');
  const runtime = await prepareCodexRuntime(cfg);
  assert.equal(parse(await readFile(path.join(runtime.home, 'config.toml'), 'utf8')).model_reasoning_effort, 'max');
  await assert.rejects(updateCodexNativeSettings(cfg, { reasoning_effort: 'inherit' }), /Invalid native Codex/);
});

test('ACP accepts max in global, group and environment settings and rejects unknown efforts', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { baseDir: dir, configPath: path.join(dir, 'susuro.toml') };
  const fromEnv = buildSusuroConfig({ ...options, env: { ...env, ACP_CODEX_REASONING_EFFORT: ' max ' } });
  assert.equal(fromEnv.acp.reasoningEffort, 'max');
  assert.throws(() => buildSusuroConfig({ ...options, env: { ...env, ACP_CODEX_REASONING_EFFORT: 'unknown' } }),
    /Invalid ACP_CODEX_REASONING_EFFORT/);

  const acp = { reasoning_effort: 'max' };
  await writeFile(options.configPath, stringify({ acp, groups: { '123': { acp } } }));
  const cfg = buildSusuroConfig({ ...options, env });
  assert.equal(cfg.acp.reasoningEffort, 'max');
  assert.equal(cfg.groups['123']?.acp?.reasoningEffort, 'max');
  assert.equal(AcpModelTomlSchema.safeParse({ reasoning_effort: 'unknown' }).success, false);
});

test('inherited bearer and auth data never appear in generated TOML or credential status', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-codex-runtime-'));
  try {
    const sourceKey = 'fixture-provider-secret-1234';
    const authKey = 'fixture-openai-secret-5678';
    await writeFile(path.join(dir, 'config.toml'), stringify({
      model_provider: 'fixture', model: 'source-model',
      model_providers: { fixture: {
        name: 'Fixture', base_url: 'https://example.invalid/v1',
        experimental_bearer_token: sourceKey, http_headers: { Authorization: sourceKey },
      } },
    }));
    await writeFile(path.join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: authKey, tokens: { access_token: authKey } }));
    const cfg = {
      ...buildSusuroConfig({ configPath: path.join(dir, 'susuro.toml'), env }).acp,
      codexSourceHome: dir,
      codexIsolatedHome: path.join(dir, 'isolated'),
    };
    const runtime = await prepareCodexRuntime(cfg);
    const isolatedToml = await readFile(path.join(runtime.home, 'config.toml'), 'utf8');
    assert.equal(isolatedToml.includes(sourceKey), false);
    assert.equal(isolatedToml.includes(authKey), false);
    assert.equal(Object.values(runtime.env).includes(sourceKey), true);
    await assert.rejects(readFile(path.join(runtime.home, 'auth.json')), { code: 'ENOENT' });
    const status = await inspectCodexNativeSettings(cfg);
    assert.equal(JSON.stringify(status).includes(sourceKey), false);
    assert.equal(JSON.stringify(status).includes(authKey), false);
    await writeFile(path.join(dir, 'codex.toml'), stringify({
      model_provider: 'fixture', model_providers: {
        fixture: { name: 'Changed', base_url: 'https://different.invalid/v1' },
      },
      features: { shell_tool: false },
    }));
    await updateCodexNativeSettings(cfg, { model: 'native-changed', model_provider: 'fixture' });
    const changedRuntime = await prepareCodexRuntime(cfg);
    assert.equal(Object.values(changedRuntime.env).includes(sourceKey), false);
    assert.equal(changedRuntime.resolved.model, 'native-changed');
    assert.deepEqual(Object.keys(parse(await readFile(path.join(dir, 'codex.toml'), 'utf8'))).sort(),
      ['features', 'model', 'model_provider', 'model_providers']);
    assert.equal((await readFile(path.join(dir, 'auth.json'), 'utf8')).includes(authKey), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed credentials are protected and bound to Provider and Base URL', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-managed-key-'));
  const envName = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME';
  const oldDataHome = process.env[envName];
  process.env[envName] = dir;
  const key = 'fixture-managed-secret-9876';
  try {
    const configPath = path.join(dir, 'susuro.toml');
    const provider = { name: 'Fixture', base_url: 'https://fixture.invalid/v1' };
    const config = { gateway_models: {
      decision: { provider: 'fixture', model: 'decision-id' },
      bert: { provider: 'fixture', model: 'bert-id' },
      memory: { provider: 'fixture', model: 'memory-id' },
      providers: { fixture: provider },
    } };
    const source = stringify(config);
    await writeFile(configPath, source);
    const cfg = buildSusuroConfig({ configPath, baseDir: dir, env: { ...env, ACP_CODEX_SOURCE_HOME: dir } });
    assert.equal(GatewayModelTomlSchema.safeParse({ memory: { provider: 'missing', model: 'test' } }).success, false);
    assert.equal(GatewayModelTomlSchema.safeParse({ providers: { fixture: { ...provider, env_key: 'ONEBOT_ACCESS_TOKEN' } } }).success, false);
    await updateGatewayProviderCredential(cfg.gatewayModels, 'fixture', key);
    const { credentials } = await inspectGatewayModelSettings(cfg.gatewayModels);
    assert.deepEqual(credentials.fixture, { configured: true, source: 'managed', lastFour: '9876' });
    const runtime = await prepareCodexRuntime(cfg.acp);
    assert.equal(Object.values(runtime.env).includes(key), false);
    assert.equal((await readFile(path.join(runtime.home, 'config.toml'), 'utf8')).includes(key), false);
    assert.equal(await readFile(configPath, 'utf8'), source);
    const store = path.join(dir, 'susuro', 'provider-credentials');
    const files = await readdir(store);
    assert.equal(files.length, 1);
    const file = path.join(store, files[0]!);
    if (process.platform === 'win32') assert.equal((await readFile(file)).includes(Buffer.from(key)), false);
    else assert.equal((await stat(file)).mode & 0o777, 0o600);
    const changed = {
      ...cfg.gatewayModels,
      providers: { fixture: { name: 'Fixture', base_url: 'https://different.invalid/v1' } },
    };
    assert.equal((await inspectGatewayModelSettings(changed)).credentials.fixture?.configured, false);
    await updateGatewayProviderCredential(cfg.gatewayModels, 'fixture', null);
    assert.equal((await inspectGatewayModelSettings(cfg.gatewayModels)).credentials.fixture?.configured, false);
  } finally {
    if (oldDataHome === undefined) delete process.env[envName];
    else process.env[envName] = oldDataHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a managed ACP key overrides the native Provider key and falls back after removal', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'susuro-acp-key-'));
  const envName = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME';
  const oldDataHome = process.env[envName];
  process.env[envName] = dir;
  try {
    const cfg = buildSusuroConfig({ baseDir: dir, env: { ...env, ACP_CODEX_SOURCE_HOME: dir } }).acp;
    const key = 'fixture-managed-4321';
    const nativeKey = 'fixture-native-0000';
    const baseUrl = 'https://fixture.invalid/v1';
    const pathToSource = path.join(dir, 'config.toml');
    const source = stringify({ model_provider: 'fixture', model_providers: {
      fixture: { name: 'Fixture', base_url: baseUrl, experimental_bearer_token: nativeKey },
    } });
    await writeFile(pathToSource, source);
    assert.equal(await updateAcpProviderApiKey(cfg, { providerId: 'fixture', baseUrl: 'https://other.invalid/v1', key }), false);
    assert.equal(await updateAcpProviderApiKey(cfg, { providerId: 'fixture', baseUrl, key }), true);
    const status = await inspectCodexNativeSettings(cfg);
    assert.deepEqual(status.credential, { providerId: 'fixture', baseUrl, configured: true, source: 'managed', lastFour: '4321' });
    assert.equal(JSON.stringify(status).includes(key), false);
    const { home, env: runtimeEnv } = await prepareCodexRuntime(cfg);
    assert.equal(Object.values(runtimeEnv).includes(key), true);
    assert.equal(Object.values(runtimeEnv).includes(nativeKey), false);
    assert.equal((await readFile(path.join(home, 'config.toml'), 'utf8')).includes(key), false);
    assert.equal(await readFile(pathToSource, 'utf8'), source);

    await updateAcpProviderApiKey(cfg, { providerId: 'fixture', baseUrl, key: null });
    assert.equal((await inspectCodexNativeSettings(cfg)).credential?.source, 'codex');
    assert.equal(Object.values((await prepareCodexRuntime(cfg)).env).includes(nativeKey), true);
  } finally {
    if (oldDataHome === undefined) delete process.env[envName];
    else process.env[envName] = oldDataHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('gateway model config unifies bert/memory roles, rejects legacy llm/embedding slots, and normalizes URLs', async () => {
  const parsed = GatewayModelTomlSchema.parse({
    memory: { provider: 'fixture', model: 'qwen-plus' },
    bert: { provider: 'fixture', model: 'Qwen/Qwen3-Embedding-0.6B' },
    providers: { fixture: { name: 'Fixture', base_url: 'https://fixture.invalid/v1' } },
  });
  assert.equal(
    GatewayModelTomlSchema.safeParse({
      embedding: { provider: 'fixture', model: 'x' },
      providers: { fixture: { name: 'Fixture', base_url: 'https://fixture.invalid/v1' } },
    }).success,
    false,
  );
  assert.equal(
    GatewayModelTomlSchema.safeParse({
      llm: { provider: 'fixture', model: 'gpt-4o-mini' },
      providers: { fixture: { name: 'Fixture', base_url: 'https://fixture.invalid/v1' } },
    }).success,
    false,
  );
  const direct = await resolveGatewayRoleEndpoint(parsed, 'memory');
  assert.equal(direct?.model, 'qwen-plus');
  assert.equal(direct?.resolvedFromRole, 'memory');

  const reasoning = GatewayModelTomlSchema.parse({
    ...parsed,
    memory: { ...parsed.memory, reasoning_effort: 'low' },
  });
  assert.equal(reasoning.memory?.reasoning_effort, 'low');
  assert.equal(GatewayModelTomlSchema.safeParse({
    ...parsed,
    bert: { ...parsed.bert, reasoning_effort: 'low' },
  }).success, false);

  const resolvedBert = await resolveGatewayRoleEndpoint(parsed, 'bert');
  assert.equal(resolvedBert?.model, 'Qwen/Qwen3-Embedding-0.6B');
  assert.equal(resolvedBert?.resolvedFromRole, 'bert');

  assert.equal(normalizeOpenAiUrl('https://api.example.com', 'models'), 'https://api.example.com/v1/models');
  assert.equal(normalizeOpenAiUrl('https://api.example.com/v1/', 'chat/completions'), 'https://api.example.com/v1/chat/completions');
  assert.equal(normalizeOpenAiUrl('https://relay.example.com/custom/v2', 'embeddings'), 'https://relay.example.com/custom/v2/embeddings');
});

test('audio transcription accepts a local HTTP origin in the gateway model config', () => {
  const asr = { base_url: 'http://127.0.0.1:18082' };
  assert.deepEqual(TomlConfigSchema.parse({ gateway_models: { asr } }).gateway_models?.asr, asr);
  assert.equal(GatewayModelTomlSchema.safeParse({ asr: { base_url: 'http://[::1]:18082/' } }).success, true);
  for (const base_url of [
    'http://192.0.2.1:18082',
    'https://localhost:18082',
    'http://user:password@localhost:18082',
    'http://localhost:18082/transcribe',
    'http://localhost:18082/?query=test',
    'http://localhost:18082/#fragment',
  ]) {
    assert.equal(GatewayModelTomlSchema.safeParse({ asr: { base_url } }).success, false, base_url);
  }
});

test('speech synthesis settings survive TOML parsing and reject invalid endpoints and identities', () => {
  const tts = {
    base_url: 'http://127.0.0.1:18085',
    model: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
    voice: 'susuro',
  };
  const asr = { base_url: 'http://127.0.0.1:18082' };
  const parsed = GatewayModelTomlSchema.parse({ asr, tts });
  const roundTrip = TomlConfigSchema.parse(parse(stringify({ gateway_models: parsed })));
  assert.deepEqual(roundTrip.gateway_models?.tts, tts);
  assert.deepEqual(roundTrip.gateway_models?.asr, asr);
  for (const invalid of [
    { ...tts, base_url: 'http://192.0.2.1:18085' },
    { ...tts, base_url: 'http://127.0.0.1:18085/v1' },
    { ...tts, base_url: 'http://user:password@localhost:18085' },
    { ...tts, model: '' },
    { ...tts, voice: '' },
    { ...tts, voice: 'susuro/other' },
  ]) {
    assert.equal(GatewayModelTomlSchema.safeParse({ tts: invalid }).success, false);
  }
});

test('vision model settings use the configured provider and persist through TOML', async () => {
  const vision = { provider: 'fixture', model: 'vision-model' };
  const parsed = GatewayModelTomlSchema.parse({
    vision,
    providers: { fixture: { name: 'Vision', base_url: 'https://example.invalid/v1' } },
  });
  assert.deepEqual(TomlConfigSchema.parse(parse(stringify({ gateway_models: parsed }))).gateway_models?.vision, vision);
  assert.equal((await resolveGatewayRoleEndpoint(parsed, 'vision'))?.model, vision.model);
  assert.equal(GatewayModelTomlSchema.safeParse({ vision }).success, false);
});
