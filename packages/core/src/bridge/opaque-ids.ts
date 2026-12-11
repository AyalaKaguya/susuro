import { MIN_BARE_ID_DIGITS } from '../onebot/protocol.js';
import { replaceFaceIdsInText } from '../onebot/qq-faces.js';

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

  entries(): IterableIterator<[K, V]> {
    return this.forward.entries();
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

export interface OpaqueUserPersistence {
  getOrCreateOpaqueUserRef(scopeId: string, userId: string): string;
  resolveOpaqueUserId(scopeId: string, userRef: string): string | undefined;
  listOpaqueUsers?(scopeId: string): readonly { readonly userId: string; readonly userRef: string }[];
}

/**
 * Per-conversation bidirectional opaque handle translator.
 * Ensures raw QQ user IDs, group IDs, and OneBot message IDs never leak into Agent prompts or tool outputs.
 */
export class OpaqueIdMapper {
  private users = new BoundedBiMap<string, string>(5000);
  private readonly messages: BoundedBiMap<string, string>;
  private readonly assets: BoundedBiMap<string, string>;
  private readonly folders = new BoundedBiMap<string, string>(500);
  private readonly sensitiveUsers = new Set<string>();
  private readonly sensitiveGroups = new Set<string>();
  private readonly sensitiveMessages = new Set<string>();
  private persistence?: OpaqueUserPersistence;
  private userSeq = 0;
  private msgSeq = 0;
  private assetSeq = 0;
  private folderSeq = 0;

  constructor(
    readonly scopeId: string,
    readonly botId: number,
    options?: { readonly persistence?: OpaqueUserPersistence; readonly messageCapacity?: number; readonly assetCapacity?: number },
  ) {
    this.messages = new BoundedBiMap(options?.messageCapacity ?? 2000);
    this.assets = new BoundedBiMap(options?.assetCapacity ?? 1000);
    if (botId > 0) this.registerSensitiveUserIds([botId]);
    if (scopeId.startsWith('private:')) this.registerSensitiveUserIds([scopeId.slice(8)]);
    else this.registerSensitiveGroupIds([scopeId.replace(/^scope:/u, '')]);
    this.setUserPersistence(options?.persistence);
  }

  setUserPersistence(persistence?: OpaqueUserPersistence): void {
    if (persistence === this.persistence) return;
    this.persistence = persistence;
    this.users = new BoundedBiMap(5000);
    this.userSeq = 0;
    for (const { userId, userRef } of persistence?.listOpaqueUsers?.(this.scopeId) ?? []) {
      this.registerSensitiveUserIds([userId]);
      this.users.set(userId, userRef);
    }
  }

  registerSensitiveUserIds(ids: Iterable<string | number>): void {
    for (const id of ids) if (/^[1-9]\d*$/u.test(String(id))) this.sensitiveUsers.add(String(id));
  }

  registerSensitiveGroupIds(ids: Iterable<string | number>): void {
    for (const id of ids) if (/^[1-9]\d*$/u.test(String(id))) this.sensitiveGroups.add(String(id));
  }

  registerSensitiveMessageIds(ids: Iterable<string>): void {
    for (const id of ids) if (id.trim()) this.sensitiveMessages.add(id.trim());
  }

  sensitiveIdentityIds(): readonly string[] {
    return [...this.sensitiveUsers, ...this.sensitiveGroups];
  }

  sensitiveMessageIds(): Iterable<string> {
    return this.sensitiveMessages.values();
  }

  toUserRef(userId: number | string): string {
    const key = String(userId).trim();
    if (this.botId > 0 && key === String(this.botId)) return 'bot';
    if (!key || key === '0' || key === 'unknown') return 'u0';
    this.registerSensitiveUserIds([key]);
    const existing = this.users.getByKey(key);
    if (existing) return existing;
    const ref = this.persistence?.getOrCreateOpaqueUserRef(this.scopeId, key) ?? `u${++this.userSeq}`;
    this.users.set(key, ref);
    return ref;
  }

  resolveUserKey(ref: string): string | undefined {
    const normalized = ref.trim();
    if (normalized === 'bot' && this.botId > 0) return String(this.botId);
    if (!/^u[1-9]\d*$/u.test(normalized)) return undefined;
    const cached = this.users.getByValue(normalized);
    if (cached) return cached;
    const stored = this.persistence?.resolveOpaqueUserId(this.scopeId, normalized);
    if (stored) {
      this.registerSensitiveUserIds([stored]);
      this.users.set(stored, normalized);
    }
    return stored;
  }

  resolveUserId(ref: string): number | undefined {
    const id = Number(this.resolveUserKey(ref));
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }

  listUserRefs(): ReadonlyArray<readonly [string, number]> {
    const out: Array<readonly [string, number]> = [];
    for (const [userKey, ref] of this.users.entries()) {
      const uid = Number(userKey);
      if (Number.isSafeInteger(uid) && uid > 0) {
        out.push([ref, uid] as const);
      }
    }
    return out;
  }

  toMsgRef(messageId: string): string {
    const clean = messageId.trim();
    this.registerSensitiveMessageIds([clean]);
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

  toFolderRef(folderId: string): string {
    const clean = folderId.trim();
    const existing = this.folders.getByKey(clean);
    if (existing) return existing;
    const ref = `f${++this.folderSeq}`;
    this.folders.set(clean, ref);
    return ref;
  }

  resolveFolderId(ref: string): string | undefined {
    return this.folders.getByValue(ref.trim());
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

    const describe = (digits: string): string => {
      if (this.sensitiveGroups.has(digits) && digits !== String(this.botId)) return '当前群聊';
      const uid = Number(digits);
      if (!Number.isSafeInteger(uid) || uid <= 0) return '某成员';
      const ref = this.toUserRef(uid);
      if (ref === 'bot') return 'Susuro(bot)';
      const name = resolveDisplayName?.(uid)?.trim();
      if (!name || /^QQ\s*[:：]\s*\d+$|^成员_\d{4}$/iu.test(name)) return ref;
      return `${name}(${ref})`;
    };
    const replyRef = (raw: string) => this.resolveMessageId(raw) !== undefined ? raw : this.toMsgRef(raw);

    out = out
      .replace(/(?:@|QQ\s*[:：]\s*)(\d+)(?!\d)/giu, (match, digits: string) => `${match.startsWith('@') ? '@' : ''}${describe(digits)}`)
      .replace(/\[(?:回复[:：]|CQ:reply,id=)([^\]]+)\]/gu, (_, id: string) => `[回复:${replyRef(id.trim())}]`)
      .replace(/(?:scope:|group_)(\d+)(?!\d)/gu, (match, id: string) => this.sensitiveGroups.has(id) ? '当前群聊' : match)
      .replace(/(?:private:|private_)(\d+)(?!\d)/gu, (match, id: string) => this.sensitiveUsers.has(id) ? '当前私聊' : match)
      .replace(/成员_\d{4}(?!\d)/gu, '成员');

    // Preserve handles while matching whole digit runs, including signed OneBot message IDs.
    out = out.replace(/(?<!\d)-?\d+(?!\d)/gu, (id, offset: number, source: string) => {
      const digits = id.replace(/^-/u, '');
      if (digits.length < MIN_BARE_ID_DIGITS) return id;
      if (id === digits && /[umaf]/u.test(source[offset - 1] ?? '') && (
        this.resolveMessageId(source.slice(offset - 1, offset + id.length)) !== undefined
        || this.resolveAssetKey(source.slice(offset - 1, offset + id.length)) !== undefined
        || this.resolveFolderId(source.slice(offset - 1, offset + id.length)) !== undefined
        || this.users.getByValue(source.slice(offset - 1, offset + id.length)) !== undefined
      )) return id;
      const sign = id === digits ? '' : '-';
      if (this.botId > 0 && digits === String(this.botId)) return `${sign}bot`;
      if (this.sensitiveGroups.has(digits)) return `${sign}当前群聊`;
      if (this.sensitiveUsers.has(digits)) return `${sign}${this.toUserRef(digits)}`;
      if (this.sensitiveMessages.has(id)) return this.toMsgRef(id);
      return this.sensitiveMessages.has(digits) ? `${sign}${this.toMsgRef(digits)}` : id;
    });
    // Imported and derived message IDs may contain letters. Check complete tokens and
    // prefer an already issued handle when its spelling coincides with a source ID.
    out = out.replace(/(?<![\w-])[a-zA-Z0-9_-]+(?:[:.][a-zA-Z0-9_-]+)*(?![\w-])/gu, id =>
      this.sensitiveMessages.has(id) && !/^-?\d+$/u.test(id) && !this.resolveMessageId(id)
        ? this.toMsgRef(id) : id);

    return out
      .replace(/([（(](u\d+|bot)[）)])(?:\s*[（(]\2[）)])+/gu, '$1')
      .replace(/(?<![\w])(u\d+|bot)\s*[（(]\1[）)]/gu, '$1');
  }
}
