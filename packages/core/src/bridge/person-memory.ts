import { isIdentityAlias, normalizePersonName } from '../infra/memory/identities.js';
import type { ArchiveSearchOptions, ArchiveSearchResult, PersonDossier, PersonIdentityHint, PersonStats } from '../infra/memory/people.js';
import type { MemoryEntityRecord, MemoryRawMessage } from '../infra/memory/types.js';
import type { ChatMessageDto } from './chat-context-store.js';
import type { OpaqueIdMapper } from './opaque-ids.js';

export interface PersonProfileOptions {
  readonly windowDays?: number;
  readonly includeStats: boolean;
  readonly includeEpisodes: boolean;
  readonly includeRelations: boolean;
  readonly sampleMessages: number;
}

export interface PersonProfileResult {
  readonly identity?: PersonIdentityHint;
  readonly dossier: PersonDossier;
  readonly stats?: PersonStats;
  readonly sampleMessages: readonly MemoryRawMessage[];
}

export interface PersonMemoryHooks {
  enabled(scopeId: string): boolean;
  getPersonProfile(scopeId: string, userId: string, options: PersonProfileOptions): PersonProfileResult;
  listPersonIdentityHints(scopeId: string): readonly PersonIdentityHint[];
  searchArchiveMessages(scopeId: string, options: ArchiveSearchOptions): ArchiveSearchResult;
  getArchiveMessage?(scopeId: string, messageId: string): MemoryRawMessage | undefined;
}

function formatBeijingIso(ts: number | null): string | null {
  if (ts === null || !Number.isFinite(ts)) return null;
  const shanghai = new Date(ts + 8 * 3_600_000);
  return `${shanghai.toISOString().slice(0, 19)}+08:00`;
}

export function archiveMessagesToDtos(mapper: OpaqueIdMapper, messages: readonly MemoryRawMessage[]): ChatMessageDto[] {
  mapper.registerSensitiveUserIds(messages.map(row => row.sender_id));
  mapper.registerSensitiveMessageIds(messages.flatMap(row => row.reply_to ? [row.msg_id, row.reply_to] : [row.msg_id]));
  return messages.map(row => {
    const userRef = mapper.toUserRef(row.sender_id);
    const text = mapper.sanitizeText(row.content);
    return {
      msg_ref: mapper.toMsgRef(row.msg_id),
      user_ref: userRef,
      speaker: mapper.sanitizeText(normalizePersonName(row.sender_name)) || userRef,
      time: new Date(row.timestamp).toISOString(),
      ...(row.reply_to ? { reply_to_ref: mapper.toMsgRef(row.reply_to) } : {}),
      text,
      mentions: [...new Set([...text.matchAll(/@(u\d+|bot)\b/gu)].map(match => match[1]!))],
      assets: [],
    };
  });
}

export function projectPersonProfile(mapper: OpaqueIdMapper, userId: string, profile: PersonProfileResult, currentName?: string) {
  const { dossier, identity, stats, sampleMessages } = profile;
  const entities = [...dossier.personEntities, ...dossier.neighborEntities];
  mapper.registerSensitiveUserIds([userId, ...(stats?.interactions.map(row => row.targetUserId) ?? []), ...entities.flatMap(e => e.externalId ?? [])]);
  const evidence = (ids: readonly string[]) => ids.map(id => mapper.toMsgRef(id));
  mapper.registerSensitiveMessageIds([
    ...dossier.profiles.flatMap(row => row.evidenceIds), ...dossier.profileDiffs.flatMap(row => row.evidenceIds),
    ...dossier.episodes.flatMap(row => row.evidenceIds), ...dossier.relations.flatMap(row => row.evidenceIds),
  ]);
  const userRef = mapper.toUserRef(userId);
  const nameOf = (raw: string) => mapper.sanitizeText(normalizePersonName(raw));
  const displayName = nameOf(currentName || identity?.names[0] || dossier.profiles[0]?.personName || '') || userRef;
  const aliases = [...new Set([...(identity?.names ?? []), ...(identity?.aliases ?? [])].map(nameOf))]
    .filter(name => name && name !== displayName && !isIdentityAlias(name));
  const entityById = new Map(entities.map(e => [e.entityId, e]));
  const projectEntity = (entity: MemoryEntityRecord | undefined) => entity && ({
    name: entity.entityType === 'Person' ? nameOf(entity.canonicalName) : mapper.sanitizeText(entity.canonicalName),
    type: entity.entityType,
    ...(entity.externalId ? { user_ref: mapper.toUserRef(entity.externalId) } : {}),
  });
  return {
    member: { user_ref: userRef, display_name: displayName, aliases },
    ...(stats ? { stats: {
      ...stats,
      timezone: 'Asia/Shanghai',
      first_message_time: formatBeijingIso(stats.firstMessageAt),
      last_message_time: formatBeijingIso(stats.lastMessageAt),
      interactions: stats.interactions.map(row => ({ target_user_ref: mapper.toUserRef(row.targetUserId), replyCount: row.replyCount })),
    } } : {}),
    profiles: Object.fromEntries(dossier.profiles.map(row => [row.field, row.value])),
    profile_diffs: dossier.profileDiffs.map(row => ({
      field: row.field, op: row.op, old_value: row.oldValue, new_value: row.newValue,
      at: row.createdAt, reason: row.reason, evidence_refs: evidence(row.evidenceIds),
    })),
    relations: dossier.relations.map(row => ({
      source: projectEntity(entityById.get(row.sourceEntityId)), target: projectEntity(entityById.get(row.targetEntityId)),
      predicate: row.predicate, confidence: row.confidence, evidence_refs: evidence(row.evidenceIds),
    })),
    episodes: dossier.episodes.map(row => ({
      title: row.title, summary: row.summary, importance: row.importance, start_ts: row.startTs, end_ts: row.endTs,
      evidence_refs: evidence(row.evidenceIds),
    })),
    sample_messages: archiveMessagesToDtos(mapper, sampleMessages),
  };
}
