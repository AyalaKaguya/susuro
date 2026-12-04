import { createHash } from 'node:crypto';
import { normalizeEntityKey } from './graph-merger.js';
import { entityEmbeddingText, isIdentityAlias, normalizePersonName } from './identities.js';
import type { MemoryEntityRecord, MemoryProfileSnapshotRecord, MemoryRawMessage, MemoryRelationRecord } from './types.js';

export interface IdentityCleanupGraphReport {
  readonly removedIdAliases: number;
  readonly boundPeople: number;
  readonly splitPeople: number;
  readonly mergedPeople: number;
  readonly relationsMoved: number;
  readonly unassignedEntityEvidence: number;
  readonly unassignedRelationEvidence: number;
  readonly relationsHeld: number;
}

export interface IdentityCleanupRunReport extends IdentityCleanupGraphReport {
  readonly runId: string;
  readonly profileNames: number;
  readonly profileDiffNames: number;
  readonly vectorsRebuilt: number;
  readonly vectorsRemoved: number;
  readonly personEntitiesBefore: number;
  readonly personEntitiesAfter: number;
}

export interface IdentityCleanupOptions {
  readonly dryRun?: boolean;
  readonly runId?: string;
  readonly embed?: (input: { readonly model: string; readonly texts: readonly string[] }) => Promise<readonly Float32Array[]>;
}

type ArchivedRecord = { readonly kind: 'entity' | 'relation'; readonly id: string; readonly payload: unknown };

function stableId(prefix: 'ent' | 'rel', ...parts: readonly string[]): string {
  return `${prefix}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`;
}

const isNumericAlias = (alias: string) => /^(?:QQ\s*[:：]\s*)?[1-9]\d{4,14}$/iu.test(alias.trim());
const aliasId = (alias: string) => alias.replace(/^QQ\s*[:：]\s*/iu, '').trim();
const nameKey = (name: string) => normalizeEntityKey(normalizePersonName(name));
const hasName = (name: string) => name && !isIdentityAlias(name) && !['成员', '未知成员'].includes(name);
const distinct = (values: readonly string[]) => [...new Set(values)];

export function archivedPersonNames(messages: readonly MemoryRawMessage[]): Map<string, string[]> {
  const byUser = new Map<string, Set<string>>();
  for (const row of [...messages].sort((a, b) => b.timestamp - a.timestamp)) {
    const name = normalizePersonName(row.sender_name);
    if (!hasName(name)) continue;
    let names = byUser.get(row.sender_id);
    if (!names) byUser.set(row.sender_id, names = new Set());
    names.add(name);
  }
  return new Map([...byUser].map(([id, names]) => [id, [...names]]));
}

export function planGraphIdentityCleanup(input: {
  readonly entities: readonly MemoryEntityRecord[];
  readonly relations: readonly MemoryRelationRecord[];
  readonly messages: readonly MemoryRawMessage[];
  readonly namesByUser: ReadonlyMap<string, readonly string[]>;
  readonly profileSnapshots: readonly MemoryProfileSnapshotRecord[];
  readonly previousConflicts: readonly MemoryEntityRecord[];
  readonly now: string;
}): {
  readonly entities: readonly MemoryEntityRecord[];
  readonly relations: readonly MemoryRelationRecord[];
  readonly vectorEntities: readonly MemoryEntityRecord[];
  readonly removedEntityIds: readonly string[];
  readonly archived: readonly ArchivedRecord[];
  readonly report: IdentityCleanupGraphReport;
} {
  const { messages, namesByUser, now } = input;
  const byMessageId = new Map(messages.map(row => [row.msg_id, row]));
  const knownIds = new Set(messages.map(row => row.sender_id));
  const nameKeysByUser = new Map([...namesByUser].map(([id, names]) => [id, new Set(names.map(nameKey))]));
  const profilesByUser = new Map<string, MemoryProfileSnapshotRecord[]>();
  for (const profile of input.profileSnapshots) {
    const profiles = profilesByUser.get(profile.personId) ?? [];
    profiles.push(profile);
    profilesByUser.set(profile.personId, profiles);
  }
  const archived: ArchivedRecord[] = [];
  let removedIdAliases = 0;
  let boundPeople = 0;
  let splitPeople = 0;
  let mergedPeople = 0;
  let unassignedEntityEvidence = 0;
  let unassignedRelationEvidence = 0;
  let relationsHeld = 0;
  let relationsMoved = 0;

  const splits = new Map<string, readonly MemoryEntityRecord[]>();
  const canonicalRedirects = new Map<string, string>();
  const output = new Map<string, MemoryEntityRecord>();
  const explicitIds = (row: MemoryEntityRecord) => distinct([...(row.externalId ? [row.externalId] : []),
    ...row.aliases.filter(isNumericAlias).map(aliasId).filter(id => knownIds.has(id))]);
  const aliasOwners = (name: string, ids: readonly string[], sourceEvidence: ReadonlySet<string>) => {
    const exact = ids.filter(id => nameKeysByUser.get(id)?.has(nameKey(name)));
    if (exact.length) return exact;
    const needle = name.toLowerCase();
    if (needle.length < 2 || !hasName(name)) return [];
    return ids.filter(id => profilesByUser.get(id)?.some(profile => profile.value.toLowerCase().includes(needle)
      && profile.evidenceIds.some(messageId => sourceEvidence.has(messageId) && byMessageId.get(messageId)?.content.toLowerCase().includes(needle))));
  };

  for (const row of input.entities) {
    const isPerson = row.entityType === 'Person';
    const numeric = row.aliases.filter(alias => isNumericAlias(alias) && (isPerson || knownIds.has(aliasId(alias))));
    const aliases = distinct(row.aliases.filter(alias => !numeric.includes(alias) && !/^u\d+$/iu.test(alias.trim()))
      .map(alias => isPerson ? normalizePersonName(alias) : alias).filter(Boolean));
    removedIdAliases += row.aliases.length - row.aliases.filter(alias => !numeric.includes(alias) && !/^u\d+$/iu.test(alias.trim())).length;
    if (!isPerson) {
      output.set(row.entityId, aliases.length === row.aliases.length ? row : { ...row, aliases, updatedAt: now });
      continue;
    }

    const explicit = explicitIds(row);
    const evidence = row.evidenceIds.flatMap(id => byMessageId.get(id) ?? []);
    const keys = new Set([row.canonicalName, ...aliases].filter(hasName).map(nameKey));
    const nameMatches = distinct(evidence.filter(message => keys.has(nameKey(message.sender_name)) && /^[1-9]\d*$/u.test(message.sender_id))
      .map(message => message.sender_id));
    const ids = explicit.length ? explicit : nameMatches.length === 1 ? nameMatches : [];
    if (ids.length <= 1) {
      const externalId = ids[0] ?? null;
      const canonicalName = normalizePersonName(row.canonicalName) || (externalId && namesByUser.get(externalId)?.[0]) || '成员';
      if (externalId && !row.externalId) boundPeople += 1;
      output.set(row.entityId, canonicalName !== row.canonicalName || externalId !== (row.externalId ?? null)
        || aliases.join('\0') !== row.aliases.join('\0') ? { ...row, canonicalName, externalId, aliases, updatedAt: now } : row);
      continue;
    }

    splitPeople += 1;
    const evidenceByUser = new Map(ids.map(id => [id, evidence.filter(message => message.sender_id === id)]));
    const namesFor = (id: string) => nameKeysByUser.get(id) ?? new Set<string>();
    const sourceEvidence = new Set(row.evidenceIds);
    const owners = (name: string) => aliasOwners(name, ids, sourceEvidence);
    const sameName = owners(row.canonicalName);
    const primary = row.externalId || (sameName.length === 1 ? sameName[0] : undefined)
      || [...ids].sort((a, b) => evidenceByUser.get(b)!.length - evidenceByUser.get(a)!.length || a.localeCompare(b))[0]!;
    const parts = ids.map(id => {
      const ownEvidence = evidenceByUser.get(id)!;
      const originalName = normalizePersonName(row.canonicalName);
      const ownAliases = aliases.filter(alias => {
        const hits = owners(alias);
        return hits.length === 1 && hits[0] === id;
      });
      const memberNames = namesByUser.get(id) ?? [];
      const canonicalName = id === primary && namesFor(id).has(nameKey(originalName)) ? originalName
        : memberNames.find(name => owners(name).length === 1) || memberNames[0] || ownAliases[0] || '成员';
      return {
        ...row,
        entityId: id === primary ? row.entityId : stableId('ent', row.entityId, id),
        externalId: id,
        canonicalName,
        aliases: distinct([...ownAliases, ...memberNames.filter(name => owners(name).length === 1)])
          .filter(alias => nameKey(alias) !== nameKey(canonicalName)),
        description: '群聊成员',
        mentionCount: Math.max(1, Math.round(row.mentionCount * ownEvidence.length / Math.max(1, row.evidenceIds.length))),
        evidenceIds: ownEvidence.map(message => message.msg_id),
        reason: '依据归档发言者区分成员身份',
        updatedAt: now,
      };
    });
    const unassignedIds = row.evidenceIds.filter(id => !ids.includes(byMessageId.get(id)?.sender_id ?? ''));
    unassignedEntityEvidence += unassignedIds.length;
    archived.push({ kind: 'entity', id: row.entityId, payload: { original: row, unassignedIds } });
    for (const part of parts) output.set(part.entityId, part);
    splits.set(row.entityId, parts);
  }

  // A previously split node keeps its source evidence in the cleanup archive.
  for (const original of input.previousConflicts) {
    const ids = explicitIds(original);
    if (ids.length < 2) continue;
    const evidence = new Set(original.evidenceIds);
    const ownedAliases = new Map<string, string[]>();
    for (const alias of original.aliases.map(normalizePersonName).filter(hasName)) {
      const owners = aliasOwners(alias, ids, evidence);
      if (owners.length !== 1) continue;
      const owned = ownedAliases.get(owners[0]!) ?? [];
      owned.push(alias);
      ownedAliases.set(owners[0]!, owned);
    }
    for (const row of output.values()) {
      if (row.entityType !== 'Person' || !row.externalId) continue;
      const existing = new Set([row.canonicalName, ...row.aliases].map(nameKey));
      const extra = distinct(ownedAliases.get(row.externalId) ?? []).filter(alias => !existing.has(nameKey(alias)));
      if (extra.length) output.set(row.entityId, { ...row, aliases: [...row.aliases, ...extra], updatedAt: now });
    }
  }

  // Fold nodes for the same verified member, keeping an existing bound node when available.
  const previouslyBound = new Set(input.entities.filter(row => row.externalId).map(row => row.entityId));
  const byUser = new Map<string, MemoryEntityRecord[]>();
  for (const row of output.values()) {
    if (row.entityType !== 'Person' || !row.externalId) continue;
    const group = byUser.get(row.externalId) ?? [];
    group.push(row);
    byUser.set(row.externalId, group);
  }
  for (const group of byUser.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => Number(previouslyBound.has(b.entityId)) - Number(previouslyBound.has(a.entityId))
      || b.evidenceIds.length - a.evidenceIds.length || a.entityId.localeCompare(b.entityId));
    const [winner, ...others] = group as [MemoryEntityRecord, ...MemoryEntityRecord[]];
    for (const row of others) {
      canonicalRedirects.set(row.entityId, winner.entityId);
      output.delete(row.entityId);
      archived.push({ kind: 'entity', id: row.entityId, payload: { mergedInto: winner.entityId, original: row } });
    }
    mergedPeople += others.length;
    output.set(winner.entityId, {
      ...winner,
      aliases: distinct(group.flatMap(row => [row.canonicalName, ...row.aliases]))
        .filter(alias => hasName(alias) && nameKey(alias) !== nameKey(winner.canonicalName)),
      evidenceIds: distinct(group.flatMap(row => row.evidenceIds)),
      firstBatchId: group.map(row => row.firstBatchId).sort()[0]!,
      lastBatchId: group.map(row => row.lastBatchId).sort().at(-1)!,
      mentionCount: group.reduce((sum, row) => sum + row.mentionCount, 0),
      updatedAt: now,
    });
  }

  const redirect = (id: string) => canonicalRedirects.get(id) ?? id;
  const endpointFor = (oldId: string, evidence: MemoryRawMessage | undefined): string | undefined => {
    const parts = splits.get(oldId);
    if (!parts) return redirect(oldId);
    if (!evidence) return undefined;
    const speaker = parts.find(part => part.externalId === evidence.sender_id);
    if (speaker) return redirect(speaker.entityId);
    const content = evidence.content.toLowerCase();
    const matches = parts.filter(part => [part.canonicalName, ...part.aliases]
      .some(name => name.length >= 2 && hasName(name) && content.includes(name.toLowerCase())));
    return matches.length === 1 ? redirect(matches[0]!.entityId) : undefined;
  };

  const relations: MemoryRelationRecord[] = [];
  const affectedKeys = new Set<string>();
  const edgeKey = (row: MemoryRelationRecord) => JSON.stringify([row.sourceEntityId, row.predicate.trim().toLowerCase(), row.targetEntityId]);
  for (const row of input.relations) {
    const split = splits.has(row.sourceEntityId) || splits.has(row.targetEntityId);
    const source = redirect(row.sourceEntityId);
    const target = redirect(row.targetEntityId);
    if (!split && source === row.sourceEntityId && target === row.targetEntityId) {
      relations.push(row);
      continue;
    }
    const resolved = new Map<string, { source: string; target: string; ids: string[] }>();
    const unassignedIds: string[] = [];
    if (!split && source !== target) resolved.set(JSON.stringify([source, target]), { source, target, ids: [...row.evidenceIds] });
    else for (const id of row.evidenceIds) {
      const evidence = byMessageId.get(id);
      const from = endpointFor(row.sourceEntityId, evidence);
      const to = endpointFor(row.targetEntityId, evidence);
      if (!from || !to || from === to) {
        unassignedIds.push(id);
        continue;
      }
      const key = JSON.stringify([from, to]);
      const bucket = resolved.get(key) ?? { source: from, target: to, ids: [] };
      bucket.ids.push(id);
      resolved.set(key, bucket);
    }
    archived.push({ kind: 'relation', id: row.relationId, payload: { original: row, unassignedIds } });
    unassignedRelationEvidence += unassignedIds.length;
    if (!resolved.size) relationsHeld += 1;
    else relationsMoved += 1;
    const buckets = [...resolved.values()];
    const originalSlot = buckets.findIndex(bucket => bucket.source === row.sourceEntityId && bucket.target === row.targetEntityId);
    for (const [i, bucket] of buckets.entries()) {
      const next: MemoryRelationRecord = {
        ...row,
        relationId: i === Math.max(0, originalSlot) ? row.relationId : stableId('rel', row.relationId, bucket.source, bucket.target),
        sourceEntityId: bucket.source, targetEntityId: bucket.target, evidenceIds: bucket.ids,
        weight: Math.max(1, Math.round(row.weight * bucket.ids.length / Math.max(1, row.evidenceIds.length))),
        updatedAt: now,
      };
      affectedKeys.add(edgeKey(next));
      relations.push(next);
    }
  }
  const mergedEdges = new Map<string, MemoryRelationRecord>();
  const unchangedEdges: MemoryRelationRecord[] = [];
  for (const row of relations) {
    const key = edgeKey(row);
    if (!affectedKeys.has(key)) {
      unchangedEdges.push(row);
      continue;
    }
    const prior = mergedEdges.get(key);
    if (!prior) mergedEdges.set(key, row);
    else mergedEdges.set(key, {
      ...prior, confidence: Math.max(prior.confidence, row.confidence), weight: prior.weight + row.weight,
      firstBatchId: prior.firstBatchId < row.firstBatchId ? prior.firstBatchId : row.firstBatchId,
      lastBatchId: prior.lastBatchId > row.lastBatchId ? prior.lastBatchId : row.lastBatchId,
      evidenceIds: distinct([...prior.evidenceIds, ...row.evidenceIds]), updatedAt: now,
    });
  }

  const entities = [...output.values()];
  const oldById = new Map(input.entities.map(row => [row.entityId, row]));
  const textOf = (row: MemoryEntityRecord) => entityEmbeddingText(row.canonicalName, row.aliases, row.description);
  const vectorEntities = entities.filter(row => {
    const old = oldById.get(row.entityId);
    return !old || textOf(old) !== textOf(row);
  });
  return {
    entities, relations: [...unchangedEdges, ...mergedEdges.values()], vectorEntities,
    removedEntityIds: input.entities.filter(row => !output.has(row.entityId)).map(row => row.entityId), archived,
    report: { removedIdAliases, boundPeople, splitPeople, mergedPeople, relationsMoved, unassignedEntityEvidence, unassignedRelationEvidence, relationsHeld },
  };
}
