import type { GatewayModelConfig } from '../config/schema.js';
import { readProviderCredential, writeProviderCredential } from '../credentials/provider-credentials.js';

export interface GatewayModelCredentialStatus {
  readonly configured: boolean;
  readonly source: 'managed' | 'env' | 'none';
  readonly lastFour?: string;
}

function validKey(value: string | undefined): string | undefined {
  return value && /^[!-~]{8,2048}$/u.test(value) ? value : undefined;
}

function getProvider(config: GatewayModelConfig, id: string) {
  return Object.hasOwn(config.providers ?? {}, id) ? config.providers?.[id] : undefined;
}

async function resolveCredential(providerId: string, provider: NonNullable<GatewayModelConfig['providers']>[string]) {
  const stored = validKey(await readProviderCredential(`gateway:${providerId}`, provider.base_url));
  if (stored) return { source: 'managed', key: stored } as const;
  const fromEnv = provider.env_key ? validKey(process.env[provider.env_key]) : undefined;
  if (fromEnv) return { source: 'env', key: fromEnv } as const;
  return { source: 'none', key: undefined } as const;
}

export async function inspectGatewayModelSettings(config: GatewayModelConfig) {
  const entries = await Promise.all(Object.entries(config.providers ?? {}).map(async ([id, provider]) => {
    const { source, key } = await resolveCredential(id, provider);
    return [id, {
      configured: Boolean(key),
      source,
      ...(key && source === 'managed' && key.length >= 12 ? { lastFour: key.slice(-4) } : {}),
    } satisfies GatewayModelCredentialStatus] as const;
  }));
  return { config, credentials: Object.fromEntries(entries) };
}

export type GatewayModelRole = 'decision' | 'fast_reply' | 'bert' | 'memory' | 'vision';

export interface ResolvedGatewayProviderEndpoint {
  readonly providerId: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly source: 'managed' | 'env' | 'none';
}

export interface ResolvedGatewayRoleEndpoint extends ResolvedGatewayProviderEndpoint {
  readonly role: GatewayModelRole;
  readonly resolvedFromRole: GatewayModelRole;
  readonly model: string;
}

export async function resolveGatewayProviderEndpoint(
  config: GatewayModelConfig,
  providerId: string,
): Promise<ResolvedGatewayProviderEndpoint | undefined> {
  const provider = getProvider(config, providerId);
  if (!provider) return undefined;
  const { source, key } = await resolveCredential(providerId, provider);
  return {
    providerId,
    name: provider.name,
    baseUrl: provider.base_url,
    apiKey: key,
    source,
  };
}

export async function resolveGatewayRoleEndpoint(
  config: GatewayModelConfig,
  role: GatewayModelRole,
  fallbackRole?: GatewayModelRole,
): Promise<ResolvedGatewayRoleEndpoint | undefined> {
  const direct = config[role];
  const target = direct ?? (fallbackRole ? config[fallbackRole] : undefined);
  const resolvedFromRole = direct ? role : fallbackRole;
  if (!target || !resolvedFromRole) return undefined;
  const provider = await resolveGatewayProviderEndpoint(config, target.provider);
  if (!provider) return undefined;
  return {
    ...provider,
    role,
    resolvedFromRole,
    model: target.model,
  };
}

export async function updateGatewayProviderCredential(config: GatewayModelConfig, id: string, key: string | null) {
  const provider = getProvider(config, id);
  if (!provider || (key !== null && !validKey(key))) throw new Error('Invalid gateway Provider or credential');
  await writeProviderCredential(`gateway:${id}`, provider.base_url, key);
}
