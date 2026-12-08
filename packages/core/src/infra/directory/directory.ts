import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SusuroConfig } from '../../config.js';
import type { OneBotClient, QQObservedContact } from '../../onebot/client.js';
import { asRecord, positiveId } from '../../onebot/protocol.js';
import type { GroupRoster } from '../awareness/types.js';

const PERSIST_DEBOUNCE_MS = 2_000;
const MAX_GROUPS = 5_000;
const MAX_USERS = 20_000;

export interface DirectoryQueryOptions {
  readonly q?: string;
  readonly groupPage?: number;
  readonly userPage?: number;
  readonly pageSize?: number;
}

export interface DirectoryPageResult {
  readonly summary: DirectorySummaryRecord;
  readonly groups: DirectoryGroupRecord[];
  readonly users: DirectoryUserRecord[];
  readonly totalGroups: number;
  readonly totalUsers: number;
  readonly groupPage: number;
  readonly userPage: number;
  readonly pageSize: number;
  readonly query: string;
}

export interface DirectoryGroupRecord {
  readonly groupId: number;
  readonly groupName: string;
  readonly memberCount?: number;
  readonly lastSeenAt: number;
  readonly messageCount: number;
  readonly sources: readonly string[];
  readonly isConfigured: boolean;
  readonly isAllowed: boolean;
  readonly isBlocked: boolean;
  readonly isPrivateSourceAllowed: boolean;
}

export interface DirectoryUserRecord {
  readonly userId: number;
  readonly nickname?: string;
  readonly card?: string;
  readonly remark?: string;
  readonly displayName: string;
  readonly isFriend: boolean;
  readonly groups: readonly number[];
  readonly privateSubTypes: readonly ('friend' | 'group' | 'other')[];
  readonly lastSeenAt: number;
  readonly messageCount: number;
  readonly lastPreview?: string;
  readonly sources: readonly string[];
  readonly isBlocked: boolean;
  readonly isPrivateAllowed: boolean;
  readonly isPrivateBlocked: boolean;
  readonly isHighPrivilege: boolean;
}

export interface DirectorySummaryRecord {
  readonly groupCount: number;
  readonly userCount: number;
  readonly friendCount: number;
  readonly lastSyncedAt: number | null;
}

interface MutableGroup {
  groupId: number;
  groupName: string;
  memberCount?: number;
  lastSeenAt: number;
  messageCount: number;
  sources: Set<string>;
}

interface MutableUser {
  userId: number;
  nickname?: string;
  card?: string;
  remark?: string;
  isFriend: boolean;
  groups: Set<number>;
  privateSubTypes: Set<'friend' | 'group' | 'other'>;
  lastSeenAt: number;
  messageCount: number;
  lastPreview?: string;
  sources: Set<string>;
}

interface PersistedDirectory {
  lastSyncedAt?: number | null;
  groups?: Array<{
    groupId: number;
    groupName: string;
    memberCount?: number;
    lastSeenAt: number;
    messageCount: number;
    sources?: string[];
  }>;
  users?: Array<{
    userId: number;
    nickname?: string;
    card?: string;
    remark?: string;
    isFriend?: boolean;
    groups?: number[];
    privateSubTypes?: Array<'friend' | 'group' | 'other'>;
    lastSeenAt: number;
    messageCount: number;
    lastPreview?: string;
    sources?: string[];
  }>;
}

interface GroupConfigSets {
  readonly configuredGroups: ReadonlySet<number>;
  readonly allowedGroups: ReadonlySet<number>;
  readonly blockedGroups: ReadonlySet<number>;
  readonly privateAllowedGroups: ReadonlySet<number>;
}

interface UserConfigSets {
  readonly blockedUsers: ReadonlySet<number>;
  readonly privateAllowedUsers: ReadonlySet<number>;
  readonly privateBlockedUsers: ReadonlySet<number>;
  readonly highPrivilegeIds: ReadonlySet<number>;
}

function buildGroupConfigSets(cfg: SusuroConfig): GroupConfigSets {
  return {
    configuredGroups: new Set(cfg.qq.groupIds),
    allowedGroups: new Set(cfg.firewall.allowedGroups),
    blockedGroups: new Set(cfg.firewall.blockedGroups),
    privateAllowedGroups: new Set(cfg.firewall.privateAllowedGroups),
  };
}

function buildUserConfigSets(cfg: SusuroConfig): UserConfigSets {
  return {
    blockedUsers: new Set(cfg.firewall.blockedUsers),
    privateAllowedUsers: new Set(cfg.firewall.privateAllowedUsers),
    privateBlockedUsers: new Set(cfg.firewall.privateBlockedUsers),
    highPrivilegeIds: new Set(cfg.qq.highPrivilegeIds),
  };
}

function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export class ContactDirectory {
  private readonly groups = new Map<number, MutableGroup>();
  private readonly users = new Map<number, MutableUser>();
  private readonly storageFile?: string;
  private botId?: number;
  private lastSyncedAt: number | null = null;
  private persistTimer?: NodeJS.Timeout;
  private dirty = false;
  private flushing: Promise<void> | null = null;
  private lastSeededConfig?: SusuroConfig;

  constructor(options: { storageDir?: string; botId?: number } = {}) {
    this.botId = options.botId;
    if (options.storageDir) {
      this.storageFile = path.join(options.storageDir, 'contacts.json');
      this.loadFromDisk();
    }
  }

  setBotId(botId: number): void {
    this.botId = botId;
  }

  private loadFromDisk(): void {
    if (!this.storageFile || !existsSync(this.storageFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storageFile, 'utf8')) as PersistedDirectory;
      this.lastSyncedAt = typeof parsed.lastSyncedAt === 'number' ? parsed.lastSyncedAt : null;
      for (const g of parsed.groups ?? []) {
        const gid = positiveId(g.groupId);
        if (!gid) continue;
        this.groups.set(gid, {
          groupId: gid,
          groupName: cleanName(g.groupName) ?? `群 ${gid}`,
          memberCount: typeof g.memberCount === 'number' ? g.memberCount : undefined,
          lastSeenAt: typeof g.lastSeenAt === 'number' ? g.lastSeenAt : 0,
          messageCount: typeof g.messageCount === 'number' ? g.messageCount : 0,
          sources: new Set(Array.isArray(g.sources) ? g.sources : []),
        });
      }
      for (const u of parsed.users ?? []) {
        const uid = positiveId(u.userId);
        if (!uid || uid === this.botId) continue;
        this.users.set(uid, {
          userId: uid,
          nickname: cleanName(u.nickname),
          card: cleanName(u.card),
          remark: cleanName(u.remark),
          isFriend: Boolean(u.isFriend),
          groups: new Set((u.groups ?? []).filter((id): id is number => typeof id === 'number' && id > 0)),
          privateSubTypes: new Set(
            (u.privateSubTypes ?? []).filter(
              (t): t is 'friend' | 'group' | 'other' => t === 'friend' || t === 'group' || t === 'other',
            ),
          ),
          lastSeenAt: typeof u.lastSeenAt === 'number' ? u.lastSeenAt : 0,
          messageCount: typeof u.messageCount === 'number' ? u.messageCount : 0,
          lastPreview: cleanName(u.lastPreview),
          sources: new Set(Array.isArray(u.sources) ? u.sources : []),
        });
      }
    } catch {
      // Ignore corrupt cache file and start clean
    }
  }

  private schedulePersist(): void {
    this.dirty = true;
    if (!this.storageFile || this.persistTimer || this.flushing) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush().catch(() => {});
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private buildPersistPayload(): PersistedDirectory {
    return {
      lastSyncedAt: this.lastSyncedAt,
      groups: [...this.groups.values()].map(g => ({
        groupId: g.groupId,
        groupName: g.groupName,
        ...(g.memberCount !== undefined ? { memberCount: g.memberCount } : {}),
        lastSeenAt: g.lastSeenAt,
        messageCount: g.messageCount,
        sources: [...g.sources],
      })),
      users: [...this.users.values()].map(u => ({
        userId: u.userId,
        ...(u.nickname ? { nickname: u.nickname } : {}),
        ...(u.card ? { card: u.card } : {}),
        ...(u.remark ? { remark: u.remark } : {}),
        isFriend: u.isFriend,
        groups: [...u.groups],
        privateSubTypes: [...u.privateSubTypes],
        lastSeenAt: u.lastSeenAt,
        messageCount: u.messageCount,
        ...(u.lastPreview ? { lastPreview: u.lastPreview } : {}),
        sources: [...u.sources],
      })),
    };
  }

  async flush(): Promise<void> {
    if (!this.storageFile) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (this.flushing) {
      await this.flushing;
      if (!this.dirty) return;
    }

    const storageFile = this.storageFile;
    const task = (async () => {
      await mkdir(path.dirname(storageFile), { recursive: true });
      if (!this.dirty && !existsSync(storageFile)) {
        this.dirty = true;
      }
      while (this.dirty) {
        this.dirty = false;
        const serialized = JSON.stringify(this.buildPersistPayload());
        const tmpFile = `${storageFile}.tmp`;
        try {
          await writeFile(tmpFile, serialized, 'utf8');
          await rename(tmpFile, storageFile);
        } catch {
          await rm(tmpFile, { force: true }).catch(() => {});
          await writeFile(storageFile, serialized, 'utf8');
        }
      }
    })().finally(() => {
      if (this.flushing === task) {
        this.flushing = null;
      }
    });

    this.flushing = task;
    await task;
  }

  private evictGroupsIfNeeded(): void {
    if (this.groups.size <= MAX_GROUPS) return;
    const candidates = [...this.groups.values()]
      .filter(g => !g.sources.has('config'))
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt || a.groupId - b.groupId);
    const excess = this.groups.size - MAX_GROUPS;
    for (let i = 0; i < excess && i < candidates.length; i++) {
      this.groups.delete(candidates[i]!.groupId);
    }
  }

  private evictUsersIfNeeded(): void {
    if (this.users.size <= MAX_USERS) return;
    const candidates = [...this.users.values()]
      .filter(u => !u.sources.has('config') && !u.isFriend)
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt || a.userId - b.userId);
    const excess = this.users.size - MAX_USERS;
    for (let i = 0; i < excess && i < candidates.length; i++) {
      this.users.delete(candidates[i]!.userId);
    }
  }

  private ensureSeeded(cfg: SusuroConfig): void {
    if (this.lastSeededConfig !== cfg) {
      this.seedFromConfig(cfg);
    }
  }

  private upsertGroup(groupId: number): MutableGroup {
    let entry = this.groups.get(groupId);
    if (!entry) {
      entry = {
        groupId,
        groupName: `群 ${groupId}`,
        lastSeenAt: 0,
        messageCount: 0,
        sources: new Set(),
      };
      this.groups.set(groupId, entry);
    }
    return entry;
  }

  private upsertUser(userId: number): MutableUser {
    let entry = this.users.get(userId);
    if (!entry) {
      entry = {
        userId,
        isFriend: false,
        groups: new Set(),
        privateSubTypes: new Set(),
        lastSeenAt: 0,
        messageCount: 0,
        sources: new Set(),
      };
      this.users.set(userId, entry);
    }
    return entry;
  }

  seedFromConfig(cfg: SusuroConfig): void {
    this.botId = cfg.qq.botId;
    this.lastSeededConfig = cfg;
    let changed = false;

    const groupIds = new Set<number>([
      ...cfg.qq.groupIds,
      ...cfg.firewall.allowedGroups,
      ...cfg.firewall.blockedGroups,
      ...cfg.firewall.privateAllowedGroups,
    ]);
    for (const key of Object.keys(cfg.groups)) {
      const gid = positiveId(key);
      if (gid) groupIds.add(gid);
    }
    for (const gid of groupIds) {
      const existed = this.groups.has(gid);
      const entry = this.upsertGroup(gid);
      if (!entry.sources.has('config')) {
        entry.sources.add('config');
        changed = true;
      }
      if (!existed) changed = true;
    }

    const userIds = new Set<number>([
      ...cfg.qq.highPrivilegeIds,
      ...cfg.firewall.blockedUsers,
      ...cfg.firewall.privateAllowedUsers,
      ...cfg.firewall.privateBlockedUsers,
    ]);
    for (const key of Object.keys(cfg.permissions.userRoles)) {
      const uid = positiveId(key);
      if (uid) userIds.add(uid);
    }
    for (const uid of userIds) {
      if (uid === this.botId) continue;
      const existed = this.users.has(uid);
      const entry = this.upsertUser(uid);
      if (!entry.sources.has('config')) {
        entry.sources.add('config');
        changed = true;
      }
      if (!existed) changed = true;
    }

    if (changed) this.schedulePersist();
  }

  observeContact(contact: QQObservedContact): void {
    const ts = contact.ts > 0 ? contact.ts : Date.now();
    if (contact.groupId && contact.groupId > 0) {
      const g = this.upsertGroup(contact.groupId);
      const name = cleanName(contact.groupName);
      if (name) g.groupName = name;
      g.lastSeenAt = Math.max(g.lastSeenAt, ts);
      g.messageCount += 1;
      g.sources.add('observed');
    }

    if (contact.sourceGroupId && contact.sourceGroupId > 0) {
      const sg = this.upsertGroup(contact.sourceGroupId);
      sg.lastSeenAt = Math.max(sg.lastSeenAt, ts);
      sg.sources.add('observed');
    }

    if (contact.userId && contact.userId > 0 && contact.userId !== this.botId) {
      const u = this.upsertUser(contact.userId);
      const nick = cleanName(contact.nickname);
      const card = cleanName(contact.card);
      if (nick) u.nickname = nick;
      if (card) u.card = card;
      if (contact.groupId && contact.groupId > 0) u.groups.add(contact.groupId);
      if (contact.sourceGroupId && contact.sourceGroupId > 0) u.groups.add(contact.sourceGroupId);
      if (contact.privateSubType) {
        u.privateSubTypes.add(contact.privateSubType);
        if (contact.privateSubType === 'friend') u.isFriend = true;
      }
      u.lastSeenAt = Math.max(u.lastSeenAt, ts);
      u.messageCount += 1;
      const preview = cleanName(contact.text);
      if (preview) u.lastPreview = preview;
      u.sources.add('observed');
    }

    this.evictGroupsIfNeeded();
    this.evictUsersIfNeeded();
    this.schedulePersist();
  }

  observeRoster(roster: GroupRoster): void {
    const gid = positiveId(roster.groupId);
    if (gid) {
      const g = this.upsertGroup(gid);
      const gName = cleanName(roster.groupName);
      if (gName) g.groupName = gName;
      if (typeof roster.memberCount === 'number' && roster.memberCount >= 0) {
        g.memberCount = roster.memberCount;
      }
      g.sources.add('roster');
      g.lastSeenAt = Math.max(g.lastSeenAt, roster.updatedAt);
    }

    for (const member of roster.members.values()) {
      if (member.userId === this.botId) continue;
      const u = this.upsertUser(member.userId);
      const nick = cleanName(member.nickname);
      const card = cleanName(member.card);
      if (nick) u.nickname = nick;
      if (card) u.card = card;
      if (gid) u.groups.add(gid);
      if (member.lastActiveAt) u.lastSeenAt = Math.max(u.lastSeenAt, member.lastActiveAt);
      u.sources.add('roster');
    }

    this.schedulePersist();
  }

  async syncFromOneBot(onebot: OneBotClient): Promise<{
    groupsAdded: number;
    usersAdded: number;
    syncedAt: number;
  }> {
    let groupsAdded = 0;
    let usersAdded = 0;

    try {
      const rawGroups = await onebot.query('get_group_list', {});
      if (Array.isArray(rawGroups)) {
        for (const item of rawGroups) {
          const rec = asRecord(item);
          const gid = positiveId(rec?.group_id);
          if (!gid) continue;
          const existed = this.groups.has(gid);
          const g = this.upsertGroup(gid);
          const gName = cleanName(rec?.group_name);
          if (gName) g.groupName = gName;
          if (typeof rec?.member_count === 'number' && rec.member_count >= 0) {
            g.memberCount = rec.member_count;
          }
          g.sources.add('onebot');
          if (!existed) groupsAdded++;
        }
      }
    } catch {
      // OneBot server may reject or be disconnected
    }

    try {
      const rawFriends = await onebot.query('get_friend_list', {});
      if (Array.isArray(rawFriends)) {
        for (const item of rawFriends) {
          const rec = asRecord(item);
          const uid = positiveId(rec?.user_id);
          if (!uid || uid === this.botId) continue;
          const existed = this.users.has(uid);
          const u = this.upsertUser(uid);
          const nick = cleanName(rec?.nickname);
          const remark = cleanName(rec?.remark);
          if (nick) u.nickname = nick;
          if (remark) u.remark = remark;
          u.isFriend = true;
          u.privateSubTypes.add('friend');
          u.sources.add('onebot');
          if (!existed) usersAdded++;
        }
      }
    } catch {
      // OneBot server may reject or be disconnected
    }

    this.lastSyncedAt = Date.now();
    this.schedulePersist();
    return { groupsAdded, usersAdded, syncedAt: this.lastSyncedAt };
  }

  private toGroupRecord(g: MutableGroup, sets: GroupConfigSets): DirectoryGroupRecord {
    return {
      groupId: g.groupId,
      groupName: g.groupName,
      ...(g.memberCount !== undefined ? { memberCount: g.memberCount } : {}),
      lastSeenAt: g.lastSeenAt,
      messageCount: g.messageCount,
      sources: [...g.sources],
      isConfigured: sets.configuredGroups.has(g.groupId),
      isAllowed: sets.allowedGroups.size === 0
        ? sets.configuredGroups.has(g.groupId)
        : sets.allowedGroups.has(g.groupId),
      isBlocked: sets.blockedGroups.has(g.groupId),
      isPrivateSourceAllowed: sets.privateAllowedGroups.has(g.groupId),
    };
  }

  private toUserRecord(u: MutableUser, sets: UserConfigSets): DirectoryUserRecord {
    const displayName = u.remark || u.card || u.nickname || `QQ ${u.userId}`;
    return {
      userId: u.userId,
      ...(u.nickname ? { nickname: u.nickname } : {}),
      ...(u.card ? { card: u.card } : {}),
      ...(u.remark ? { remark: u.remark } : {}),
      displayName,
      isFriend: u.isFriend,
      groups: [...u.groups].sort((a, b) => a - b),
      privateSubTypes: [...u.privateSubTypes],
      lastSeenAt: u.lastSeenAt,
      messageCount: u.messageCount,
      ...(u.lastPreview ? { lastPreview: u.lastPreview } : {}),
      sources: [...u.sources],
      isBlocked: sets.blockedUsers.has(u.userId),
      isPrivateAllowed: sets.privateAllowedUsers.has(u.userId),
      isPrivateBlocked: sets.privateBlockedUsers.has(u.userId),
      isHighPrivilege: sets.highPrivilegeIds.has(u.userId),
    };
  }

  private matchesGroupTerm(g: MutableGroup, term: string): boolean {
    if (!term) return true;
    return String(g.groupId).includes(term) || g.groupName.toLowerCase().includes(term);
  }

  private matchesUserTerm(u: MutableUser, term: string): boolean {
    if (!term) return true;
    const displayName = (u.remark || u.card || u.nickname || `QQ ${u.userId}`).toLowerCase();
    return (
      String(u.userId).includes(term)
      || displayName.includes(term)
      || (u.nickname?.toLowerCase().includes(term) ?? false)
      || (u.card?.toLowerCase().includes(term) ?? false)
      || (u.remark?.toLowerCase().includes(term) ?? false)
    );
  }

  listGroups(cfg: SusuroConfig): DirectoryGroupRecord[] {
    this.ensureSeeded(cfg);
    const sets = buildGroupConfigSets(cfg);
    return [...this.groups.values()]
      .sort((a, b) => a.groupId - b.groupId)
      .map(g => this.toGroupRecord(g, sets));
  }

  listUsers(cfg: SusuroConfig): DirectoryUserRecord[] {
    this.ensureSeeded(cfg);
    const sets = buildUserConfigSets(cfg);
    return [...this.users.values()]
      .sort((a, b) => a.userId - b.userId)
      .map(u => this.toUserRecord(u, sets));
  }

  queryDirectory(cfg: SusuroConfig, opts: DirectoryQueryOptions = {}): DirectoryPageResult {
    this.ensureSeeded(cfg);
    const term = (opts.q ?? '').trim().toLowerCase();
    const pageSize = clampInt(opts.pageSize, 50, 1, 200);

    const matchedGroups: MutableGroup[] = [];
    for (const g of this.groups.values()) {
      if (this.matchesGroupTerm(g, term)) matchedGroups.push(g);
    }
    matchedGroups.sort((a, b) => a.groupId - b.groupId);
    const totalGroups = matchedGroups.length;
    const maxGroupPage = Math.max(1, Math.ceil(totalGroups / pageSize));
    const groupPage = clampInt(opts.groupPage, 1, 1, maxGroupPage);
    const gStart = (groupPage - 1) * pageSize;
    const groupSets = buildGroupConfigSets(cfg);
    const groups = matchedGroups.slice(gStart, gStart + pageSize).map(g => this.toGroupRecord(g, groupSets));

    const matchedUsers: MutableUser[] = [];
    for (const u of this.users.values()) {
      if (this.matchesUserTerm(u, term)) matchedUsers.push(u);
    }
    matchedUsers.sort((a, b) => a.userId - b.userId);
    const totalUsers = matchedUsers.length;
    const maxUserPage = Math.max(1, Math.ceil(totalUsers / pageSize));
    const userPage = clampInt(opts.userPage, 1, 1, maxUserPage);
    const uStart = (userPage - 1) * pageSize;
    const userSets = buildUserConfigSets(cfg);
    const users = matchedUsers.slice(uStart, uStart + pageSize).map(u => this.toUserRecord(u, userSets));

    return {
      summary: this.getSummary(cfg),
      groups,
      users,
      totalGroups,
      totalUsers,
      groupPage,
      userPage,
      pageSize,
      query: opts.q ?? '',
    };
  }

  search(
    cfg: SusuroConfig,
    q = '',
    type: 'all' | 'group' | 'user' = 'all',
    limit = 30,
  ): { groups: DirectoryGroupRecord[]; users: DirectoryUserRecord[] } {
    this.ensureSeeded(cfg);
    const term = q.trim().toLowerCase();
    const maxItems = clampInt(limit, 30, 1, 200);

    let groups: DirectoryGroupRecord[] = [];
    if (type !== 'user') {
      const matched: MutableGroup[] = [];
      for (const g of this.groups.values()) {
        if (this.matchesGroupTerm(g, term)) matched.push(g);
      }
      matched.sort((a, b) => a.groupId - b.groupId);
      const sets = buildGroupConfigSets(cfg);
      groups = matched.slice(0, maxItems).map(g => this.toGroupRecord(g, sets));
    }

    let users: DirectoryUserRecord[] = [];
    if (type !== 'group') {
      const matched: MutableUser[] = [];
      for (const u of this.users.values()) {
        if (this.matchesUserTerm(u, term)) matched.push(u);
      }
      matched.sort((a, b) => a.userId - b.userId);
      const sets = buildUserConfigSets(cfg);
      users = matched.slice(0, maxItems).map(u => this.toUserRecord(u, sets));
    }

    return { groups, users };
  }

  isUserInGroups(userId: number, groupIds: readonly number[]): boolean {
    if (groupIds.length === 0) return false;
    const user = this.users.get(userId);
    if (!user || user.groups.size === 0) return false;
    for (const gid of groupIds) {
      if (user.groups.has(gid)) return true;
    }
    return false;
  }

  getSummary(cfg: SusuroConfig): DirectorySummaryRecord {
    this.ensureSeeded(cfg);
    let friendCount = 0;
    for (const u of this.users.values()) {
      if (u.isFriend) friendCount++;
    }
    return {
      groupCount: this.groups.size,
      userCount: this.users.size,
      friendCount,
      lastSyncedAt: this.lastSyncedAt,
    };
  }
}
