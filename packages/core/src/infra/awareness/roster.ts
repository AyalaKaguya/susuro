import type { OneBotQueryAction } from '../../onebot/client.js';
import type { QQInbound, QQSenderInfo, QQSenderRole, RecordData } from '../../onebot/protocol.js';
import { asRecord, positiveId } from '../../onebot/protocol.js';
import type { GroupRoster, MemberProfile } from './types.js';

export interface RosterQueryClient {
  query<T = unknown>(action: OneBotQueryAction, params?: RecordData, signal?: AbortSignal): Promise<T | undefined>;
}

function roleLabel(role: QQSenderRole | undefined): string | undefined {
  if (role === 'owner') return '群主';
  if (role === 'admin') return '管理员';
  return undefined;
}

/**
 * Lazy-loaded, TTL-cached group info & member roster store, updated live by inbound sender metadata.
 */
export class GroupRosterCache {
  private readonly rosters = new Map<string, {
    groupName?: string;
    memberCount?: number;
    members: Map<number, MemberProfile>;
    updatedAt: number;
  }>();
  private readonly inFlight = new Map<string, Promise<GroupRoster | undefined>>();

  constructor(
    private readonly queryClient?: RosterQueryClient,
    private readonly getTtlMs: () => number = () => 600_000,
  ) {}

  observeInbound(inbound: QQInbound): void {
    this.observeSender(inbound.groupId, inbound.userId, inbound.sender, inbound.ts);
  }

  observeSender(
    groupId: string,
    userId: number,
    sender: QQSenderInfo | undefined,
    ts: number,
  ): void {
    if (groupId.startsWith('private:')) return;
    const entry = this.ensureEntry(groupId);
    const prev = entry.members.get(userId);
    const nextActive = prev?.lastActiveAt !== undefined ? Math.max(prev.lastActiveAt, ts) : ts;
    entry.members.set(userId, {
      userId,
      nickname: sender?.nickname ?? prev?.nickname,
      card: sender?.card ?? prev?.card,
      role: sender?.role ?? prev?.role,
      lastActiveAt: nextActive,
    });
  }

  getRoster(groupId: string): GroupRoster | undefined {
    const entry = this.rosters.get(groupId);
    if (!entry) return undefined;
    return {
      groupId,
      groupName: entry.groupName,
      memberCount: entry.memberCount,
      members: entry.members,
      updatedAt: entry.updatedAt,
    };
  }

  getMember(groupId: string, userId: number): MemberProfile | undefined {
    return this.rosters.get(groupId)?.members.get(userId);
  }

  hasMemberInGroups(userId: number, groupIds: readonly number[]): boolean {
    for (const gid of groupIds) {
      if (this.rosters.get(String(gid))?.members.has(userId)) {
        return true;
      }
    }
    return false;
  }

  getDisplayLabel(groupId: string, userId: number, fallback = `QQ:${userId}`): string {
    const profile = this.getMember(groupId, userId);
    const name = profile?.card || profile?.nickname || fallback;
    const roleTag = roleLabel(profile?.role);
    return roleTag ? `${name}(${roleTag})` : name;
  }

  async ensureFresh(groupId: string, force = false, now = Date.now()): Promise<GroupRoster | undefined> {
    if (groupId.startsWith('private:') || !this.queryClient) {
      return this.getRoster(groupId);
    }
    const numericGroup = positiveId(groupId);
    if (!numericGroup) return undefined;

    const existing = this.rosters.get(groupId);
    if (!force && existing && existing.updatedAt > 0 && now - existing.updatedAt < this.getTtlMs()) {
      return this.getRoster(groupId);
    }

    const pending = this.inFlight.get(groupId);
    if (pending) return await pending;

    const task = this.fetchAndStore(groupId, numericGroup, now).finally(() => {
      this.inFlight.delete(groupId);
    });
    this.inFlight.set(groupId, task);
    return await task;
  }

  private ensureEntry(groupId: string) {
    let entry = this.rosters.get(groupId);
    if (!entry) {
      entry = { members: new Map(), updatedAt: 0 };
      this.rosters.set(groupId, entry);
    }
    return entry;
  }

  private async fetchAndStore(groupId: string, numericGroup: number, now: number): Promise<GroupRoster | undefined> {
    if (!this.queryClient) return undefined;
    const [rawInfo, rawMembers] = await Promise.all([
      this.queryClient.query('get_group_info', { group_id: numericGroup }),
      this.queryClient.query('get_group_member_list', { group_id: numericGroup }),
    ]);

    const entry = this.ensureEntry(groupId);
    const info = asRecord(rawInfo);
    if (info) {
      if (typeof info.group_name === 'string' && info.group_name.trim()) {
        entry.groupName = info.group_name.trim().slice(0, 80);
      }
      if (typeof info.member_count === 'number' && Number.isSafeInteger(info.member_count)) {
        entry.memberCount = info.member_count;
      }
    }

    if (Array.isArray(rawMembers)) {
      for (const item of rawMembers) {
        const rec = asRecord(item);
        const uid = positiveId(rec?.user_id);
        if (!uid) continue;
        const prev = entry.members.get(uid);
        const role = rec?.role === 'owner' || rec?.role === 'admin' || rec?.role === 'member'
          ? rec.role
          : prev?.role;
        const nickname = typeof rec?.nickname === 'string' && rec.nickname.trim()
          ? rec.nickname.trim().slice(0, 64)
          : prev?.nickname;
        const card = typeof rec?.card === 'string' && rec.card.trim()
          ? rec.card.trim().slice(0, 64)
          : prev?.card;
        entry.members.set(uid, {
          userId: uid,
          nickname,
          card,
          role,
          lastActiveAt: prev?.lastActiveAt,
        });
      }
    }

    if (info || Array.isArray(rawMembers)) {
      entry.updatedAt = now;
    }
    return this.getRoster(groupId);
  }
}
