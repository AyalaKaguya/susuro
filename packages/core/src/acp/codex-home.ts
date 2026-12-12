import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'smol-toml';
import { z } from 'zod';
import type { AcpConfig } from '../config.js';
import {
  AcpBaseUrlSchema,
  AcpModelTomlSchema,
  AcpProviderIdSchema,
  type AcpModelProvider,
  type RoleName,
  type SusuroConfig,
} from '../infra/config/schema.js';
import { readProviderCredential, writeProviderCredential } from '../infra/credentials/provider-credentials.js';
import { installGlobalAcpSkills, loadGlobalAcpSkills } from './global-skills.js';

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function hasAnyTool(allowedTools: readonly string[], targets: readonly string[]): boolean {
  const targetSet = new Set(targets.map(t => t.toLowerCase()));
  return allowedTools.some(entry => {
    const normalized = entry.trim().toLowerCase();
    return normalized === '*' || targetSet.has(normalized);
  });
}

export function hasShellTool(allowedTools: readonly string[]): boolean {
  return hasAnyTool(allowedTools, ['execute', 'shell', 'shell_tool']);
}

export function hasWebSearchTool(allowedTools: readonly string[]): boolean {
  return hasAnyTool(allowedTools, ['web_search', 'websearch', 'fetch']);
}

export function hasViewImageTool(allowedTools: readonly string[]): boolean {
  return hasAnyTool(allowedTools, ['read', 'view_image', 'viewimage']);
}

export function hasSubagentTool(allowedTools: readonly string[]): boolean {
  return hasAnyTool(allowedTools, [
    'subagent',
    'subagents',
    'multi_agent',
    'multi_agent_v2',
    'collab',
    'spawn_agent',
  ]);
}

const ACTIVE_FEATURE_ROLES: readonly RoleName[] = [
  'admin',
  'member',
  'stranger',
];

/**
 * Aggregate all tools enabled across global ACP config, 3-tier role policies,
 * and per-group overrides so Codex's process-level feature flags match runtime RBAC grants.
 */
export function collectRuntimeAllowedTools(config: SusuroConfig): string[] {
  const tools = new Set<string>(config.acp.allowedTools);
  for (const role of ACTIVE_FEATURE_ROLES) {
    for (const tool of config.permissions.roles[role].allowedTools) {
      tools.add(tool);
    }
  }
  for (const group of Object.values(config.groups)) {
    for (const tool of group.acp?.allowedTools ?? []) {
      tools.add(tool);
    }
    const groupRoles = group.permissions?.roles;
    if (!groupRoles) continue;
    for (const role of ACTIVE_FEATURE_ROLES) {
      for (const tool of groupRoles[role]?.allowedTools ?? []) {
        tools.add(tool);
      }
    }
  }
  return [...tools];
}

/**
 * Aggregate all external MCP servers granted across global ACP config, 3-tier role policies,
 * and per-group overrides so Codex loads approved MCP servers once while runtime RBAC filters per turn.
 */
export function collectRuntimeAllowedMcpServers(config: SusuroConfig): string[] {
  const servers = new Set<string>(config.acp.allowedMcpServers);
  for (const role of ACTIVE_FEATURE_ROLES) {
    for (const srv of config.permissions.roles[role].allowedMcpServers) {
      servers.add(srv);
    }
  }
  for (const group of Object.values(config.groups)) {
    for (const srv of group.acp?.allowedMcpServers ?? []) {
      servers.add(srv);
    }
    const groupRoles = group.permissions?.roles;
    if (!groupRoles) continue;
    for (const role of ACTIVE_FEATURE_ROLES) {
      for (const srv of groupRoles[role]?.allowedMcpServers ?? []) {
        servers.add(srv);
      }
    }
  }
  return [...servers];
}

/**
 * Build a sanitized TOML config from local ~/.codex/config.toml.
 * Preserves model/provider/auth settings while stripping desktop plugins,
 * hooks, notify commands, memories, and unapproved MCP servers.
 */
export function buildSanitizedCodexConfig(
  sourceToml: string,
  acpConfig: AcpConfig,
  extraAllowedTools?: readonly string[],
  extraAllowedMcpServers?: readonly string[],
): string {
  const parsed = parseSourceConfig(sourceToml);
  const { effective } = resolveModels(parsed, acpConfig);
  return renderCodexConfig(parsed, acpConfig, extraAllowedTools, effective, false, undefined, extraAllowedMcpServers);
}

function renderCodexConfig(
  parsed: Record<string, unknown>,
  acpConfig: AcpConfig,
  extraAllowedTools: readonly string[] | undefined,
  effective: ResolvedAcpModelSettings,
  useEphemeralAuth = false,
  globalSkills = loadGlobalAcpSkills(acpConfig.globalSkills),
  extraAllowedMcpServers?: readonly string[],
): string {
  const output: Record<string, unknown> = {};
  for (const field of ['model', 'model_provider', 'openai_base_url', 'chatgpt_base_url',
    'model_context_window', 'model_auto_compact_token_limit'] as const) {
    if (effective[field] !== undefined) output[field] = effective[field];
  }
  if (effective.reasoning_effort) output.model_reasoning_effort = effective.reasoning_effort;
  if (Object.keys(effective.model_providers).length) output.model_providers = effective.model_providers;
  if (useEphemeralAuth) output.cli_auth_credentials_store = 'ephemeral';
  output.shell_environment_policy = { exclude: ['SUSURO_PROVIDER_*', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'DEFAULT_AUTH_REQUEST'] };

  output.suppress_unstable_features_warning = true;
  output.approval_policy = 'on-request';
  output.sandbox_mode = acpConfig.sandboxMode;
  if (globalSkills.length) {
    output.developer_instructions = globalSkills.map(skill =>
      `Apply the following administrator-enabled global skill for this conversation.\n\n${skill.instructions}`,
    ).join('\n\n');
  }

  const effectiveAllowedTools = extraAllowedTools?.length
    ? [...acpConfig.allowedTools, ...extraAllowedTools]
    : acpConfig.allowedTools;

  const webSearchEnabled = hasWebSearchTool(effectiveAllowedTools);
  const subagentEnabled = hasSubagentTool(effectiveAllowedTools);
  const viewImageEnabled = hasViewImageTool(effectiveAllowedTools);
  output.web_search = webSearchEnabled ? 'live' : 'disabled';

  output.analytics = { enabled: false };

  const sourceFeatures = asObject(parsed.features);
  const features: Record<string, boolean> = {
    memories: false,
    shell_tool: hasShellTool(effectiveAllowedTools),
    web_search_request: webSearchEnabled,
    view_image: viewImageEnabled,
    respect_system_proxy: typeof sourceFeatures?.respect_system_proxy === 'boolean'
      ? sourceFeatures.respect_system_proxy
      : true,
  };
  if (subagentEnabled) {
    features.multi_agent = true;
    features.multi_agent_v2 = true;
  }
  output.features = features;

  const effectiveAllowedMcp = extraAllowedMcpServers?.length
    ? [...acpConfig.allowedMcpServers, ...extraAllowedMcpServers]
    : acpConfig.allowedMcpServers;
  const sourceMcp = asObject(parsed.mcp_servers);
  if (sourceMcp && effectiveAllowedMcp.length > 0) {
    const allowAllMcp = effectiveAllowedMcp.some(entry => entry.trim() === '*');
    const allowSet = new Set(effectiveAllowedMcp.map(entry => entry.trim()).filter(Boolean));
    const filteredMcp: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(sourceMcp)) {
      if (allowAllMcp || allowSet.has(key)) filteredMcp[key] = value;
    }
    if (Object.keys(filteredMcp).length > 0) {
      output.mcp_servers = filteredMcp;
    }
  }

  return `${stringify(output)}\n`;
}

type ModelSource = 'susuro' | 'env' | 'codex' | 'default';
export interface ResolvedAcpModelSettings {
  readonly model?: string;
  readonly model_provider: string;
  readonly reasoning_effort?: string;
  readonly model_providers: Record<string, AcpModelProvider>;
  readonly model_context_window?: number;
  readonly model_auto_compact_token_limit?: number;
  readonly openai_base_url?: string;
  readonly chatgpt_base_url?: string;
  readonly sources: Record<string, ModelSource>;
}

const BUILTIN_PROVIDERS = new Set(['openai', 'ollama', 'lmstudio', 'amazon-bedrock']);
const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1';
const NativeCodexModelSchema = AcpModelTomlSchema.pick({
  model: true,
  model_provider: true,
  reasoning_effort: true,
  model_context_window: true,
  model_auto_compact_token_limit: true,
  openai_base_url: true,
  chatgpt_base_url: true,
}).extend({ reasoning_effort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'none']).optional() });

const nativeFields = [
  'model', 'model_provider', 'reasoning_effort', 'openai_base_url', 'chatgpt_base_url',
  'model_context_window', 'model_auto_compact_token_limit',
] as const;
const safeInheritedEnvKey = /^(?:SUSURO_PROVIDER_[A-Z0-9_]+|OPENAI_API_KEY|CODEX_API_KEY|[A-Z][A-Z0-9_]*(?:_API_KEY|_ACCESS_TOKEN|_API_TOKEN))$/u;
const excludedEnvKeys = new Set(['ONEBOT_ACCESS_TOKEN', 'CONSOLE_ADMIN_TOKEN', 'GITHUB_API_TOKEN', 'GH_API_TOKEN']);
const allowedEfforts = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'none']);

function parseSourceConfig(sourceToml: string): Record<string, unknown> {
  try {
    return sourceToml.trim() ? asObject(parse(sourceToml)) ?? {} : {};
  } catch {
    throw new Error('Unable to read inherited Codex settings');
  }
}

function safeBaseUrl(value: unknown): string | undefined {
  const parsed = AcpBaseUrlSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function safeModel(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w./:@-]{1,128}$/u.test(value) ? value : undefined;
}

function sameEndpoint(a: string, b: string): boolean {
  return new URL(a).href.replace(/\/+$/u, '') === new URL(b).href.replace(/\/+$/u, '');
}

function providerEnvKey(id: string): string {
  return `SUSURO_PROVIDER_RUNTIME_KEY_${createHash('sha256').update(id).digest('hex').slice(0, 16).toUpperCase()}`;
}

function resolveModels(source: Record<string, unknown>, cfg: AcpConfig) {
  const sources: Record<string, ModelSource> = {};
  const resolve = <T>(key: string, explicit: T | undefined, inherited: T | undefined, fallback?: T, explicitSource?: ModelSource) => {
    sources[key] = inherited !== undefined ? 'codex' : explicit !== undefined ? explicitSource ?? 'susuro' : 'default';
    return inherited ?? explicit ?? fallback;
  };
  const inherited = new Map<string, { provider: AcpModelProvider; key?: string }>();
  for (const [id, value] of Object.entries(asObject(source.model_providers) ?? {})) {
    if (!AcpProviderIdSchema.safeParse(id).success || BUILTIN_PROVIDERS.has(id) ||
      ['constructor', 'prototype', '__proto__'].includes(id)) continue;
    const row = asObject(value);
    if (!row) continue;
    const baseUrl = safeBaseUrl(row.base_url);
    if (!baseUrl || (row.wire_api !== undefined && row.wire_api !== 'responses')) continue;
    const key = validKey(row.experimental_bearer_token);
    const envKey = typeof row.env_key === 'string' && safeInheritedEnvKey.test(row.env_key) && !excludedEnvKeys.has(row.env_key)
      ? row.env_key : key ? providerEnvKey(id) : undefined;
    const name = typeof row.name === 'string' && row.name.trim() && !row.name.includes(key ?? '\0') ? row.name : id;
    inherited.set(id, { provider: { name, base_url: baseUrl, wire_api: 'responses', ...(envKey ? { env_key: envKey } : {}) }, key });
  }

  const providers = Object.fromEntries([
    ...Object.entries(cfg.modelProviders ?? {}),
    ...Array.from(inherited, ([id, entry]) => [id, entry.provider] as const),
  ]);
  sources.model_providers = inherited.size ? 'codex' : Object.keys(cfg.modelProviders ?? {}).length ? 'susuro' : 'default';
  const inheritedProvider = AcpProviderIdSchema.safeParse(source.model_provider);
  const modelProvider = resolve('model_provider', cfg.modelProvider, inheritedProvider.data, 'openai')!;
  if (!BUILTIN_PROVIDERS.has(modelProvider) && !Object.hasOwn(providers, modelProvider)) {
    throw new Error('The selected ACP Provider is not defined');
  }
  const tokenLimit = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value : undefined;
  const reasoning = typeof source.model_reasoning_effort === 'string' && allowedEfforts.has(source.model_reasoning_effort)
    ? source.model_reasoning_effort : undefined;
  const configuredEffort = cfg.reasoningEffort !== 'inherit' && (cfg.modelSettingSources?.reasoning_effort || !cfg.modelSettingSources)
    ? cfg.reasoningEffort : undefined;

  const effective: ResolvedAcpModelSettings = {
    model: resolve('model', safeModel(cfg.model), safeModel(source.model), undefined, cfg.modelSettingSources?.model),
    model_provider: modelProvider,
    model_providers: providers,
    reasoning_effort: resolve('reasoning_effort', configuredEffort, reasoning,
      cfg.reasoningEffort === 'inherit' ? undefined : cfg.reasoningEffort, cfg.modelSettingSources?.reasoning_effort),
    model_context_window: resolve('model_context_window', cfg.modelContextWindow, tokenLimit(source.model_context_window)),
    model_auto_compact_token_limit: resolve('model_auto_compact_token_limit', cfg.modelAutoCompactTokenLimit, tokenLimit(source.model_auto_compact_token_limit)),
    openai_base_url: resolve('openai_base_url', cfg.openaiBaseUrl, safeBaseUrl(source.openai_base_url)),
    chatgpt_base_url: resolve('chatgpt_base_url', cfg.chatgptBaseUrl, safeBaseUrl(source.chatgpt_base_url)),
    sources,
  };
  if (effective.model_context_window && effective.model_auto_compact_token_limit &&
    effective.model_auto_compact_token_limit > effective.model_context_window) {
    throw new Error('The compaction limit must be within the model context window');
  }
  return { effective, inherited };
}

async function readOptional(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new Error('Unable to access the Codex configuration');
  }
}

async function readJsonKey(home: string): Promise<string | undefined> {
  const raw = await readOptional(path.join(home, 'auth.json'));
  try {
    return raw ? validKey(asObject(JSON.parse(raw))?.OPENAI_API_KEY) : undefined;
  } catch {
    throw new Error('Unable to read Codex authentication settings');
  }
}

function validKey(key: unknown): string | undefined {
  return typeof key === 'string' && /^[!-~]{1,2048}$/u.test(key) ? key : undefined;
}

async function readModelConfig(cfg: AcpConfig) {
  const sourceConfig = await getCodexSourceConfigPath(cfg);
  const source = parseSourceConfig(await readOptional(sourceConfig));
  return { sourceConfig, source, ...resolveModels(source, cfg) };
}

export async function getCodexSourceConfigPath(cfg: AcpConfig): Promise<string> {
  const nativePath = path.join(cfg.codexSourceHome, 'codex.toml');
  try {
    if ((await stat(nativePath)).isFile()) return nativePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unable to access the Codex configuration');
  }
  return path.join(cfg.codexSourceHome, 'config.toml');
}

export async function inspectCodexNativeSettings(cfg: AcpConfig) {
  const models = await readModelConfig(cfg);
  const { sourceConfig, source, effective } = models;
  const explicit = Object.fromEntries(nativeFields.flatMap(field => {
    const codexField = field === 'reasoning_effort' ? 'model_reasoning_effort' : field;
    return source[codexField] === undefined || effective.sources[field] !== 'codex' ? [] : [[field, effective[field]]];
  }));
  const providerId = effective.model_provider;
  const baseUrl = usesBuiltinAcp(cfg) ? providerUrl(effective, providerId) : undefined;
  let credential;
  if (baseUrl) {
    const { key, source: credentialSource } = await resolveProviderApiKey(cfg, models, providerId, baseUrl);
    credential = {
      providerId, baseUrl, configured: Boolean(key), source: credentialSource,
      ...(key && credentialSource === 'managed' && key.length >= 12 ? { lastFour: key.slice(-4) } : {}),
    };
  }
  return {
    config: { ...explicit, model_providers: effective.model_providers },
    effective,
    sourceConfig,
    sourceAuth: path.join(cfg.codexSourceHome, 'auth.json'),
    runtimeAuth: path.join(cfg.codexIsolatedHome, 'auth.json'),
    ...(credential ? { credential } : {}),
  };
}

function usesBuiltinAcp(cfg: AcpConfig): boolean {
  return cfg.preset === 'codex' && !cfg.command;
}

export async function updateCodexNativeSettings(cfg: AcpConfig, body: unknown): Promise<void> {
  const input = NativeCodexModelSchema.safeParse(body);
  if (!input.success) throw new Error('Invalid native Codex model settings');
  if (!usesBuiltinAcp(cfg)) throw new Error('Native Codex settings require the built-in ACP adapter');
  const sourceConfig = await getCodexSourceConfigPath(cfg);
  const source = parseSourceConfig(await readOptional(sourceConfig));
  const next = { ...source };
  for (const field of nativeFields) {
    const codexField = field === 'reasoning_effort' ? 'model_reasoning_effort' : field;
    const value = input.data[field];
    if (value === undefined) delete next[codexField];
    else next[codexField] = value;
  }
  resolveModels(next, cfg);
  const tempPath = path.join(cfg.codexSourceHome, `.config-${randomUUID()}.tmp`);
  let mode = 0o600;
  try {
    mode = (await stat(sourceConfig)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unable to access the Codex configuration');
  }
  await mkdir(cfg.codexSourceHome, { recursive: true, mode: 0o700 });
  try {
    await writeFile(tempPath, `${stringify(next)}\n`, { encoding: 'utf8', mode, flag: 'wx' });
    await rename(tempPath, sourceConfig);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function providerUrl(effective: ResolvedAcpModelSettings, id: string): string | undefined {
  if (id === 'openai') return effective.openai_base_url ?? DEFAULT_OPENAI_URL;
  return Object.hasOwn(effective.model_providers, id) ? effective.model_providers[id]?.base_url : undefined;
}

async function resolveProviderApiKey(
  cfg: AcpConfig,
  models: Awaited<ReturnType<typeof readModelConfig>>,
  id: string,
  baseUrl: string,
): Promise<{ key?: string; source: 'managed' | 'codex' | 'env' | 'none' }> {
  const managed = validKey(await readProviderCredential(id, baseUrl));
  if (managed) return { key: managed, source: 'managed' };
  if (id === 'openai') {
    const inheritedBaseUrl = safeBaseUrl(models.source.openai_base_url) ?? DEFAULT_OPENAI_URL;
    if (sameEndpoint(baseUrl, inheritedBaseUrl)) {
      const inheritedKey = await readJsonKey(cfg.codexSourceHome);
      if (inheritedKey) return { key: inheritedKey, source: 'codex' };
    }
    if (sameEndpoint(baseUrl, DEFAULT_OPENAI_URL) || sameEndpoint(baseUrl, inheritedBaseUrl)) {
      const env = validKey(process.env.CODEX_API_KEY) ?? validKey(process.env.OPENAI_API_KEY);
      if (env) return { key: env, source: 'env' };
    }
    return { source: 'none' };
  }
  const provider = models.effective.model_providers[id];
  const inherited = models.inherited.get(id);
  const envKey = provider?.env_key;
  const env = envKey && envKey !== providerEnvKey(id) ? validKey(process.env[envKey]) : undefined;
  if (env) return { key: env, source: 'env' };
  if (inherited?.key) return { key: inherited.key, source: 'codex' };
  return { source: 'none' };
}

export async function updateAcpProviderApiKey(
  cfg: AcpConfig,
  expected: { providerId: string; baseUrl: string; key: string | null },
): Promise<boolean> {
  if (!usesBuiltinAcp(cfg)) return false;
  if (expected.key !== null && !validKey(expected.key)) throw new Error('Invalid API Key');
  const { effective } = await readModelConfig(cfg);
  const id = effective.model_provider;
  const baseUrl = providerUrl(effective, id);
  if (!baseUrl || expected.providerId !== id || expected.baseUrl !== baseUrl) return false;
  await writeProviderCredential(id, baseUrl, expected.key);
  return true;
}

export async function resolveAcpProviderEndpoint(cfg: AcpConfig): Promise<{ baseUrl: string; apiKey?: string } | undefined> {
  if (!usesBuiltinAcp(cfg)) return undefined;
  const models = await readModelConfig(cfg);
  const providerId = models.effective.model_provider;
  const baseUrl = providerUrl(models.effective, providerId);
  if (!baseUrl) return undefined;
  const { key: apiKey } = await resolveProviderApiKey(cfg, models, providerId, baseUrl);
  return { baseUrl, apiKey };
}

export async function prepareCodexRuntime(
  cfg: AcpConfig,
  extraAllowedTools?: readonly string[],
  extraAllowedMcpServers?: readonly string[],
) {
  const models = await readModelConfig(cfg);
  const { effective } = models;
  const { source } = models;
  const activeProvider = effective.model_provider;
  const baseUrl = providerUrl(effective, activeProvider);
  const key = baseUrl ? (await resolveProviderApiKey(cfg, models, activeProvider, baseUrl)).key : undefined;
  const env: NodeJS.ProcessEnv = {};
  const providers = { ...effective.model_providers };
  if (key && activeProvider === 'openai') {
    env.CODEX_API_KEY = key;
    env.DEFAULT_AUTH_REQUEST = JSON.stringify({ methodId: 'api-key' });
  } else if (key && providers[activeProvider]) {
    const envKey = providerEnvKey(activeProvider);
    providers[activeProvider] = { ...providers[activeProvider], env_key: envKey };
    env[envKey] = key;
  }
  const usesNonDefaultEndpoint = (effective.openai_base_url && !sameEndpoint(effective.openai_base_url, DEFAULT_OPENAI_URL)) ||
    effective.chatgpt_base_url;
  const ephemeralAuth = activeProvider === 'openai' && Boolean(key || usesNonDefaultEndpoint);
  const runtimeFields = { ...effective, model_providers: providers };
  const globalSkills = loadGlobalAcpSkills(cfg.globalSkills);
  const rendered = renderCodexConfig(
    source,
    cfg,
    extraAllowedTools,
    runtimeFields,
    ephemeralAuth,
    globalSkills,
    extraAllowedMcpServers,
  );
  const home = cfg.codexIsolatedHome;
  await mkdir(home, { recursive: true, mode: 0o700 });
  const sourceHome = await realpath(cfg.codexSourceHome).catch(() => path.resolve(cfg.codexSourceHome));
  const isolatedHome = await realpath(home);
  const comparable = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (comparable(sourceHome) === comparable(isolatedHome)) {
    throw new Error('Codex source and isolated homes must be different');
  }
  await installGlobalAcpSkills(isolatedHome, globalSkills);
  const temporary = path.join(isolatedHome, `config.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, rendered, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, path.join(isolatedHome, 'config.toml'));
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return { home: isolatedHome, env, resolved: effective, globalSkills: globalSkills.map(skill => skill.id) };
}

export async function prepareIsolatedCodexHome(
  cfg: AcpConfig,
  extraAllowedTools?: readonly string[],
  extraAllowedMcpServers?: readonly string[],
): Promise<string> {
  return (await prepareCodexRuntime(cfg, extraAllowedTools, extraAllowedMcpServers)).home;
}
