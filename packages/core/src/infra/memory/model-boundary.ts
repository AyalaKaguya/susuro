import { OpaqueIdMapper } from '../../bridge/opaque-ids.js';
import { normalizeEntityKey } from './graph-merger.js';
import { isIdentityAlias, normalizePersonName } from './identities.js';
import type {
  EpisodesStageOutput,
  GraphStageOutput,
  MemoryEntityRecord,
  MemoryProfileSnapshotRecord,
  MemoryRawMessage,
  MemorySlangEntryRecord,
  SocialStageOutput,
} from './types.js';

export class MemoryModelBoundary {
  readonly messages: readonly MemoryRawMessage[];
  readonly replies: Readonly<Record<string, MemoryRawMessage>>;
  private readonly realMessages: ReadonlyMap<string, MemoryRawMessage>;
  private readonly batchUserRefs = new Map<string, string>();

  constructor(
    private readonly mapper: OpaqueIdMapper,
    messages: readonly MemoryRawMessage[],
    replies: Readonly<Record<string, MemoryRawMessage>>,
  ) {
    const all = [...Object.values(replies), ...messages];
    this.realMessages = new Map(all.map(row => [row.msg_id, row]));
    // Allocate batch evidence handles in message order, then allocate quote handles.
    for (const row of [...messages, ...Object.values(replies)]) this.mapper.toMsgRef(row.msg_id);
    for (const row of [...messages, ...Object.values(replies)]) {
      this.userRef(row.sender_id);
      if (row.reply_to) this.mapper.toMsgRef(row.reply_to);
    }
    const project = (row: MemoryRawMessage): MemoryRawMessage => ({
      msg_id: this.mapper.toMsgRef(row.msg_id),
      sender_id: this.userRef(row.sender_id),
      sender_name: this.name(row.sender_name),
      content: this.text(row.content),
      timestamp: row.timestamp,
      reply_to: row.reply_to ? this.mapper.toMsgRef(row.reply_to) : null,
    });
    this.messages = messages.map(project);
    this.replies = Object.fromEntries(Object.entries(replies).map(([id, row]) => [this.mapper.toMsgRef(id), project(row)]));
  }

  text = (text: string): string => this.mapper.sanitizeText(text);

  private name(name: string): string {
    const cleaned = normalizePersonName(this.text(normalizePersonName(name)));
    return cleaned && !isIdentityAlias(cleaned) ? cleaned : '成员';
  }

  private userRef(realId: string): string {
    const ref = this.mapper.toUserRef(realId);
    if (ref !== 'u0') this.batchUserRefs.set(ref, realId);
    return ref;
  }

  private evidence(ids: readonly string[]): string[] {
    return ids.flatMap(id => this.mapper.resolveMessageId(id) ?? []);
  }

  entities(rows: readonly MemoryEntityRecord[]): MemoryEntityRecord[] {
    return rows.map(row => ({
      ...row,
      canonicalName: row.entityType === 'Person' ? this.name(row.canonicalName) : this.text(row.canonicalName),
      externalId: row.externalId ? this.userRef(row.externalId) : null,
      aliases: row.aliases.filter(alias => !isIdentityAlias(alias)).map(this.text).filter(alias => !isIdentityAlias(alias)),
      description: this.text(row.description),
    }));
  }

  profiles(rows: readonly MemoryProfileSnapshotRecord[]): MemoryProfileSnapshotRecord[] {
    this.mapper.registerSensitiveUserIds(rows.map(row => row.personId));
    return rows.map(row => ({
      ...row,
      personId: this.userRef(row.personId),
      personName: this.name(row.personName),
      field: this.text(row.field),
      value: this.text(row.value),
    }));
  }

  slang(rows: readonly MemorySlangEntryRecord[]): MemorySlangEntryRecord[] {
    return rows.map(row => ({ ...row, term: this.text(row.term), meaning: this.text(row.meaning), examples: row.examples.map(this.text) }));
  }

  episodesForPrompt(output: EpisodesStageOutput): EpisodesStageOutput {
    const projectIds = (ids: readonly string[]) => ids.map(id => this.mapper.toMsgRef(id));
    return {
      episodes: output.episodes.map(ep => ({ ...ep, evidence_ids: projectIds(ep.evidence_ids) })),
      discarded: output.discarded.map(item => ({ ...item, msg_id: this.mapper.toMsgRef(item.msg_id) })),
    };
  }

  decodeEpisodes(output: EpisodesStageOutput): EpisodesStageOutput {
    return {
      episodes: output.episodes.map(ep => ({
        ...ep, title: this.text(ep.title), summary: this.text(ep.summary), reason: this.text(ep.reason),
        participants: ep.participants.map(this.text), evidence_ids: this.evidence(ep.evidence_ids),
      })),
      discarded: output.discarded.map(item => ({
        ...item, msg_id: this.mapper.resolveMessageId(item.msg_id) ?? '',
        evidence_ids: item.evidence_ids && this.evidence(item.evidence_ids),
        category: this.text(item.category), reason: this.text(item.reason),
      })),
    };
  }

  private identifyPerson(names: readonly string[], evidence: readonly string[], ref?: string | null): string | undefined {
    const keys = new Set(names.map(name => normalizeEntityKey(normalizePersonName(name))).filter(Boolean));
    const messages = evidence.flatMap(id => this.realMessages.get(id) ?? []);
    const explicit = ref && this.batchUserRefs.get(ref);
    if (explicit && messages.some(row => row.sender_id === explicit ||
      new RegExp(`(?<![\\w])${ref}(?![\\w])`, 'u').test(this.text(row.content)))) return explicit;
    const matches = new Set(messages.filter(row => keys.has(normalizeEntityKey(normalizePersonName(row.sender_name))))
      .map(row => row.sender_id).filter(id => id && id !== 'unknown' && id !== '0'));
    return matches.size === 1 ? matches.values().next().value : undefined;
  }

  decodeGraph(output: GraphStageOutput): GraphStageOutput {
    return {
      entities: output.entities.map(entity => {
        const evidence = this.evidence(entity.evidence_ids);
        return {
          ...entity,
          person_id: entity.entity_type === 'Person'
            ? this.identifyPerson([entity.canonical_name, ...entity.aliases], evidence, entity.person_id)
            : undefined,
          canonical_name: this.text(entity.canonical_name),
          aliases: entity.aliases.filter(alias => !isIdentityAlias(alias)).map(this.text).filter(alias => !isIdentityAlias(alias)),
          description: this.text(entity.description), evidence_ids: evidence, reason: this.text(entity.reason),
        };
      }),
      relations: output.relations.map(relation => ({
        ...relation, source: this.text(relation.source), target: this.text(relation.target),
        source_person_id: relation.source_person_id ? this.batchUserRefs.get(relation.source_person_id) : undefined,
        target_person_id: relation.target_person_id ? this.batchUserRefs.get(relation.target_person_id) : undefined,
        predicate: this.text(relation.predicate), evidence_ids: this.evidence(relation.evidence_ids), reason: this.text(relation.reason),
      })),
    };
  }

  decodeSocial(output: SocialStageOutput): SocialStageOutput {
    return {
      profile_diffs: output.profile_diffs.map(diff => {
        const personId = this.batchUserRefs.get(diff.person_id);
        if (!personId) throw new Error('Profile diff must identify a member using a supplied person_id handle');
        return {
          ...diff, person_id: personId, person_name: this.name(diff.person_name), field: this.text(diff.field),
          old_value: diff.old_value == null ? diff.old_value : this.text(diff.old_value),
          new_value: diff.new_value == null ? diff.new_value : this.text(diff.new_value),
          evidence_ids: this.evidence(diff.evidence_ids), reason: this.text(diff.reason),
        };
      }),
      slang_diffs: output.slang_diffs.map(diff => ({
        ...diff, term: this.text(diff.term), examples: diff.examples.map(this.text),
        old_meaning: diff.old_meaning == null ? diff.old_meaning : this.text(diff.old_meaning),
        new_meaning: diff.new_meaning == null ? diff.new_meaning : this.text(diff.new_meaning),
        evidence_ids: this.evidence(diff.evidence_ids), reason: this.text(diff.reason),
      })),
    };
  }
}
