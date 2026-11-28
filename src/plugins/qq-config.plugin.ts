import type { Context } from '@deepseek-ai/cordis';

export const name = 'civilis-qq-config';

export interface QQConfig {
  readonly url: string;
  readonly eventUrl?: string;
  readonly accessToken?: string;
  readonly botId: number;
  readonly groupIds: readonly number[];
  readonly readOnlyGroupIds: readonly number[];
  readonly highPrivilegeIds: readonly number[];
  readonly privateEnabled: boolean;
  readonly reconnectMs: number;
  readonly actionTimeoutMs: number;
  readonly pokeAction: 'send_poke' | 'group_poke';
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    qqConfig: QQConfig;
  }
}

function integer(key: string, raw: string, min: number, max: number): number {
  const value = /^[0-9]+$/u.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
  return value;
}

function ids(key: string, raw = ''): readonly number[] {
  const entries = raw.split(',').map(value => value.trim()).filter(Boolean);
  return Object.freeze([...new Set(entries.map(value => integer(key, value, 1, Number.MAX_SAFE_INTEGER)))]);
}

function websocketUrl(key: string, raw: string | undefined): string {
  const url = raw && URL.parse(raw);
  if (!url || (url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password || url.hash) {
    throw new Error(`Invalid ${key}. Use a WebSocket URL and supply credentials separately.`);
  }
  return url.href;
}

export function readQQConfig(env: NodeJS.ProcessEnv = process.env): QQConfig {
  if (env.ONEBOT_MODE && env.ONEBOT_MODE !== 'client') throw new Error('ONEBOT_MODE must be client');
  const groupIds = ids('QQ_GROUP_IDS', env.QQ_GROUP_IDS);
  const readOnlyGroupIds = ids('QQ_READ_ONLY_GROUP_IDS', env.QQ_READ_ONLY_GROUP_IDS);
  if (readOnlyGroupIds.some(id => !groupIds.includes(id))) {
    throw new Error('QQ_READ_ONLY_GROUP_IDS must be listed in QQ_GROUP_IDS');
  }
  const privateSetting = env.QQ_PRIVATE_ENABLED ?? '0';
  if (privateSetting !== '0' && privateSetting !== '1') throw new Error('QQ_PRIVATE_ENABLED must be 0 or 1');
  const accessToken = env.ONEBOT_ACCESS_TOKEN?.trim() || undefined;
  if (accessToken && !/^[\x21-\x7e]+$/u.test(accessToken)) throw new Error('Invalid ONEBOT_ACCESS_TOKEN');
  const pokeAction = env.ONEBOT_POKE_ACTION ?? 'send_poke';
  if (pokeAction !== 'send_poke' && pokeAction !== 'group_poke') throw new Error('Invalid ONEBOT_POKE_ACTION');
  return Object.freeze({
    url: websocketUrl('ONEBOT_URL', env.ONEBOT_URL),
    eventUrl: env.ONEBOT_EVENT_URL ? websocketUrl('ONEBOT_EVENT_URL', env.ONEBOT_EVENT_URL) : undefined,
    accessToken,
    botId: integer('QQ_BOT_ID', env.QQ_BOT_ID ?? '', 1, Number.MAX_SAFE_INTEGER),
    groupIds,
    readOnlyGroupIds,
    highPrivilegeIds: ids('HIGH_PRIV_QQ_SET', env.HIGH_PRIV_QQ_SET),
    privateEnabled: privateSetting === '1',
    reconnectMs: integer('ONEBOT_RECONNECT_MS', env.ONEBOT_RECONNECT_MS ?? '1500', 250, 60_000),
    actionTimeoutMs: integer('ONEBOT_ACTION_TIMEOUT_MS', env.ONEBOT_ACTION_TIMEOUT_MS ?? '3000', 100, 30_000),
    pokeAction,
  });
}

export function apply(ctx: Context): void {
  ctx.provide('qqConfig', readQQConfig());
}
