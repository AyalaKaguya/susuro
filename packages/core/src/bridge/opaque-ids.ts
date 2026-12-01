import { replaceFaceIdsInText } from '../onebot/qq-faces.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

class BoundedBiMap<K, V> {
  private readonly forward = new Map<K, V>();
  private readonly reverse = new Map<V, K>();

  constructor(private readonly maxEntries: number) {}

  getByKey(key: K): V | undefined {
    return this.forward.get(key);
  }

  getByValue(value: V): K | undefined {
    return this.reverse.get(value);
  }

  set(key: K, value: V, protectedKey?: K): void {
    const existing = this.forward.get(key);
    if (existing !== undefined) return;
    this.forward.set(key, value);
    this.reverse.set(value, key);

    if (this.forward.size > this.maxEntries) {
      for (const candidateKey of this.forward.keys()) {
        if (candidateKey === protectedKey) continue;
        const candidateVal = this.forward.get(candidateKey);
        this.forward.delete(candidateKey);
        if (candidateVal !== undefined) this.reverse.delete(candidateVal);
        if (this.forward.size <= this.maxEntries) break;
      }
    }
  }
}

/**
 * Per-conversation bidirectional opaque handle translator.
 * Ensures raw QQ user IDs, group IDs, and OneBot message IDs never leak into Agent prompts or tool outputs.
 */
export class OpaqueIdMapper {
  private readonly users = new BoundedBiMap<number, string>(5000);
  private readonly messages = new BoundedBiMap<string, string>(2000);
  private readonly assets = new BoundedBiMap<string, string>(1000);
  private userSeq = 0;
  private msgSeq = 0;
  private assetSeq = 0;

  constructor(
    readonly scopeId: string,
    readonly botId: number,
  ) {
    if (botId > 0) {
      this.users.set(botId, 'bot', botId);
    }
  }

  toUserRef(userId: number): string {
    if (userId === this.botId && this.botId > 0) {
      return 'bot';
    }
    const existing = this.users.getByKey(userId);
    if (existing) return existing;
    const ref = `u${++this.userSeq}`;
    this.users.set(userId, ref, this.botId);
    return ref;
  }

  resolveUserId(ref: string): number | undefined {
    const normalized = ref.trim();
    if (!normalized) return undefined;
    if (normalized === 'bot' && this.botId > 0) return this.botId;
    return this.users.getByValue(normalized);
  }

  toMsgRef(messageId: string): string {
    const clean = messageId.trim();
    const existing = this.messages.getByKey(clean);
    if (existing) return existing;
    const ref = `m${++this.msgSeq}`;
    this.messages.set(clean, ref);
    return ref;
  }

  resolveMessageId(ref: string): string | undefined {
    return this.messages.getByValue(ref.trim());
  }

  toAssetRef(assetKey: string): string {
    const clean = assetKey.trim();
    const existing = this.assets.getByKey(clean);
    if (existing) return existing;
    const ref = `a${++this.assetSeq}`;
    this.assets.set(clean, ref);
    return ref;
  }

  resolveAssetKey(ref: string): string | undefined {
    return this.assets.getByValue(ref.trim());
  }

  describeScopeLabel(): string {
    return this.scopeId.startsWith('private:') ? '当前私聊' : '当前群聊';
  }

  sanitizeText(
    text: string,
    resolveDisplayName?: (userId: number) => string | undefined,
  ): string {
    if (!text) return text;
    let out = replaceFaceIdsInText(text);

    out = out.replace(/@(\d+)\b/gu, (_, digits: string) => {
      const uid = Number(digits);
      if (!Number.isSafeInteger(uid) || uid <= 0) return '@某成员';
      const ref = this.toUserRef(uid);
      if (ref === 'bot') return '@Susuro(bot)';
      const name = resolveDisplayName?.(uid);
      return name ? `@${name}(${ref})` : `@${ref}`;
    });

    out = out.replace(/QQ:(\d+)\b/gu, (_, digits: string) => {
      const uid = Number(digits);
      if (!Number.isSafeInteger(uid) || uid <= 0) return '某成员';
      const ref = this.toUserRef(uid);
      if (ref === 'bot') return 'Susuro(bot)';
      const name = resolveDisplayName?.(uid);
      return name ? `${name}(${ref})` : ref;
    });

    out = out.replace(/\[回复:([^\]]+)\]/gu, (_, rawMsgId: string) => {
      const msgRef = this.toMsgRef(rawMsgId);
      return `[回复:${msgRef}]`;
    });

    if (this.scopeId.startsWith('private:')) {
      const peerStr = this.scopeId.slice('private:'.length);
      const escScope = escapeRegExp(this.scopeId);
      out = out.replace(new RegExp(escScope, 'gu'), '当前私聊');
      if (/^\d+$/u.test(peerStr)) {
        const peerUid = Number(peerStr);
        const peerRef = this.toUserRef(peerUid);
        const escPeer = escapeRegExp(peerStr);
        out = out.replace(new RegExp(`(?<!\\d)${escPeer}(?!\\d)`, 'gu'), peerRef);
      }
    } else if (/^\d+$/u.test(this.scopeId)) {
      const escGroup = escapeRegExp(this.scopeId);
      out = out.replace(new RegExp(`(?<!\\d)${escGroup}(?!\\d)`, 'gu'), '当前群聊');
    }

    return out;
  }
}
