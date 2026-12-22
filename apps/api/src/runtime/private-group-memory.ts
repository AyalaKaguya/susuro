import { asRecord, canUseGroup, positiveId, type PrivateGroupMemoryResult, type QQInbound } from '@susuro/core';
import type { SusuroRuntimeService } from './susuro-runtime.service.js';

const SELECTION_TTL_MS = 5 * 60_000;
const MAX_SELECTIONS = 200;
const MAX_QUERY_CHARS = 420;
const UNAVAILABLE = '当前无法召回这个群的记忆。';
const GROUP_REFERENCE = /(?:^|[\s，。！？：、]|在|从|查|这个|那个|我们|咱们|上次|之前|最近|昨天|昨晚|刚才|本)群(?:里|内|中|聊|的|上次|之前|记忆)/u;
const PAST_TOPIC = /上次|之前|以前|当时|最近|昨天|昨晚|刚才|原来|历史|记得|说过|聊过|提过|怎么说的/u;
const FOLLOW_UP = /^(?:那(?:后来|然后|还有|具体|是怎么|.{1,16}呢)|然后呢|后来呢|还有吗|还有呢|谁说的|什么时候|具体(?:怎么|说说)|再说说)/u;

interface GroupSource {
  readonly id: number;
  readonly name: string;
  readonly label: string;
}

type Selection = (
  | { readonly kind: 'choosing'; readonly query: string; readonly sources: readonly GroupSource[] }
  | { readonly kind: 'selected'; readonly query: string; readonly groupId: number }
) & { readonly expiresAt: number };

type Lookup = (groupId: string, query: string, canRead: () => boolean) => Promise<string | undefined>;

function normalized(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase();
}

function mentionsGroup(text: string, name: string): boolean {
  return name.length >= 2 && (text === name || text.includes(`「${name}」`)
    || text.includes(name.endsWith('群') ? name : `${name}群`) || text.startsWith(`${name}:`));
}

export class PrivateGroupMemory {
  private readonly selections = new Map<number, Selection>();

  constructor(private readonly runtime: SusuroRuntimeService, private readonly lookup: Lookup) {}

  clear(): void {
    this.selections.clear();
  }

  private remember(userId: number, selection: Selection): void {
    this.selections.delete(userId);
    this.selections.set(userId, selection);
    if (this.selections.size > MAX_SELECTIONS) this.selections.delete(this.selections.keys().next().value!);
  }

  private privateAllowed(inbound: QQInbound): boolean {
    const { groupId: scopeId, userId } = inbound;
    const fw = this.runtime.configService.getEffectiveGroupConfig(scopeId).firewall;
    return this.runtime.configService.get().qq.privateEnabled && fw.allowPrivate && fw.memoryRecallEnabled
      && !fw.privateBlockedUsers.includes(userId) && !fw.blockedUsers.includes(userId)
      && (!fw.privateAllowedUsers.length || fw.privateAllowedUsers.includes(userId))
      && canUseGroup(this.runtime.permission.resolvePermissions({
        scopeId, userId, privateSubType: inbound.privateSubType, sourceGroupId: inbound.sourceGroupId,
      }), 'memory');
  }

  private sourceAllowed(groupId: number, userId: number): boolean {
    if (!this.runtime.configService.get().qq.groupIds.includes(groupId)) return false;
    const scopeId = String(groupId);
    const fw = this.runtime.configService.getEffectiveGroupConfig(scopeId).firewall;
    return fw.memoryPrivateRecallEnabled && fw.memoryRecallEnabled
      && !fw.blockedGroups.includes(groupId) && !fw.blockedUsers.includes(userId)
      && (!fw.allowedGroups.length || fw.allowedGroups.includes(groupId))
      && canUseGroup(this.runtime.permission.resolvePermissions({ scopeId, userId }), 'memory');
  }

  private async verifyMember(groupId: number, userId: number, signal: AbortSignal): Promise<boolean> {
    const row = asRecord(await this.runtime.onebot.query('get_group_member_info', {
      group_id: groupId, user_id: userId, no_cache: true,
    }, signal).catch(() => undefined));
    return !signal.aborted && positiveId(row?.group_id) === groupId && positiveId(row?.user_id) === userId;
  }

  async forTurn(inbound: QQInbound, signal: AbortSignal): Promise<PrivateGroupMemoryResult | undefined> {
    const { userId } = inbound;
    if (signal.aborted || inbound.kind !== 'message' || !positiveId(userId) || inbound.groupId !== `private:${userId}`) return;
    const text = (inbound.directText || inbound.text).trim().slice(0, MAX_QUERY_CHARS);
    const query = normalized(text);
    const now = Date.now();
    const cached = this.selections.get(userId);
    const prior = cached && now < cached.expiresAt ? cached : undefined;
    this.selections.delete(userId);

    const tempGroup = inbound.privateSubType === 'group' ? inbound.sourceGroupId : undefined;
    const groupQuestion = GROUP_REFERENCE.test(query)
      || (tempGroup !== undefined && !query.includes('群') && PAST_TOPIC.test(query));
    const followUp = prior?.kind === 'selected' && (groupQuestion || FOLLOW_UP.test(query));
    if ((!query.includes('群') && !prior && !groupQuestion) || !query || !this.privateAllowed(inbound)) return;

    const groupIds = this.runtime.configService.get().qq.groupIds;
    if (!prior && !groupIds.some(id => this.runtime.configService.getEffectiveGroupConfig(String(id)).firewall.memoryPrivateRecallEnabled)) return;
    const permitted = new Set(groupIds.filter(id => this.sourceAllowed(id, userId)));
    const sources = groupIds.map(id => {
      const label = this.runtime.getDirectoryGroupLabel(String(id))?.replace(/\s+/gu, ' ').trim().slice(0, 40) || '群聊';
      return { id, name: normalized(label), label };
    });
    const matches = sources.filter(source => mentionsGroup(query, source.name)
      || (prior?.kind === 'choosing' && source.name.endsWith('群') && query === source.name.slice(0, -1)));
    const named = matches.filter(source => !matches.some(other =>
      other.name !== source.name && other.name.includes(source.name) && query.replace(other.name, '').includes(source.name) === false));
    const choice = prior?.kind === 'choosing' && /^(?:选\s*)?(\d{1,4})(?:[。.]|号)?$/u.exec(query);
    const picked = choice && prior?.kind === 'choosing' ? prior.sources[Number(choice[1]) - 1] : undefined;
    const nameOnly = prior?.kind === 'choosing' && named.length > 0
      && named.some(source => query === source.name || query === `${source.name}群` || query === source.name.replace(/群$/u, ''));
    if (choice && !picked && prior?.kind === 'choosing') {
      return {
        kind: 'notice', text: `请回复 1 到 ${prior.sources.length} 的编号，或直接说群名。`,
        onSent: () => this.remember(userId, prior),
      };
    }
    const topic = (picked || nameOnly) && prior ? prior.query : followUp && !named.length ? prior.query : text;

    let candidates: readonly GroupSource[];
    if (picked) candidates = [picked];
    else if (named.length) candidates = named;
    else if (query.includes('群') && !groupQuestion && PAST_TOPIC.test(query)) return { kind: 'notice', text: UNAVAILABLE };
    else if (followUp) candidates = sources.filter(source => source.id === prior.groupId);
    else if (groupQuestion && tempGroup !== undefined) candidates = sources.filter(source => source.id === tempGroup);
    else if (groupQuestion) candidates = sources;
    else return;

    // Only the explicitly selected or otherwise eligible sources need gateway checks.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const verified = (await Promise.all(candidates.filter(source => permitted.has(source.id)).map(async source =>
      await this.verifyMember(source.id, userId, deadline) ? source : undefined,
    ))).filter((source): source is GroupSource => source !== undefined && this.sourceAllowed(source.id, userId));
    if (signal.aborted || !this.privateAllowed(inbound)) return;
    if (!verified.length) return { kind: 'notice', text: UNAVAILABLE };
    if (verified.length > 1) {
      const labels = verified.map((source, index) => {
        const label = verified.some(other => other.id !== source.id && other.label === source.label)
          ? `${source.label}（尾号 ${String(source.id).slice(-3)}）` : source.label;
        return `${index + 1}. ${label}`;
      }).join('，');
      return {
        kind: 'notice', text: `你指哪个群？${labels}。回复编号或群名即可。`,
        onSent: () => this.remember(userId, { kind: 'choosing', query: topic, sources: verified, expiresAt: Date.now() + SELECTION_TTL_MS }),
      };
    }

    const source = verified[0]!;
    const canRead = () => !signal.aborted && this.privateAllowed(inbound) && this.sourceAllowed(source.id, userId);
    const search = (topic === text || picked || nameOnly ? topic : `${text}\n${topic}`).slice(0, MAX_QUERY_CHARS);
    let section: string | undefined;
    try {
      section = await this.lookup(String(source.id), search, canRead);
    } catch {
      return { kind: 'notice', text: '暂时无法读取群聊记忆，请稍后再试。' };
    }
    if (!canRead()) return { kind: 'notice', text: UNAVAILABLE };
    this.remember(userId, { kind: 'selected', query: topic, groupId: source.id, expiresAt: Date.now() + SELECTION_TTL_MS });
    return section?.trim()
      ? { kind: 'memory', groupLabel: source.label, section: section.trim(), canRead }
      : { kind: 'notice', text: `「${source.label}」里暂时没找到相关的记忆。` };
  }
}
