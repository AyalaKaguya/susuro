import { randomUUID } from 'node:crypto';
import { isIdentityAlias, normalizePersonName } from './identities.js';
import type {
  GraphStageOutput,
  MemoryEntityRecord,
  MemoryEntityType,
  MemoryRelationRecord,
} from './types.js';

export interface VectorEntityCandidate {
  readonly entityId: string;
  readonly score: number;
}

export function normalizeEntityKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s·•._-]+/gu, '');
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const val of values) {
    const clean = val.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

export function mergeGraphExtraction(input: {
  readonly runId: string;
  readonly batchId: string;
  readonly existingEntities: readonly MemoryEntityRecord[];
  readonly existingRelations: readonly MemoryRelationRecord[];
  readonly extracted: GraphStageOutput;
  readonly vectorCandidatesByName?: ReadonlyMap<string, readonly VectorEntityCandidate[]>;
}): {
  readonly entities: MemoryEntityRecord[];
  readonly relations: MemoryRelationRecord[];
  readonly touchedEntityIds: string[];
} {
  const now = new Date().toISOString();
  const entitiesById = new Map<string, MemoryEntityRecord>();
  const keyToEntityIds = new Map<string, Set<string>>();
  const personByExternalId = new Map<string, string>();
  const extractedByKey = new Map<string, Set<string>>();

  const indexKey = (index: Map<string, Set<string>>, name: string, id: string) => {
    const key = normalizeEntityKey(name);
    if (!key) return;
    let ids = index.get(key);
    if (!ids) index.set(key, ids = new Set());
    ids.add(id);
  };

  const indexEntityKeys = (entity: MemoryEntityRecord) => {
    if (entity.entityType === 'Person' && entity.externalId) personByExternalId.set(entity.externalId, entity.entityId);
    indexKey(keyToEntityIds, entity.canonicalName, entity.entityId);
    for (const alias of entity.aliases) {
      if (!isIdentityAlias(alias)) indexKey(keyToEntityIds, alias, entity.entityId);
    }
  };
  const entitiesForKeys = (index: Map<string, Set<string>>, names: readonly string[]) =>
    [...new Set(names.flatMap(name => [...(index.get(normalizeEntityKey(name)) ?? [])]))].map(id => entitiesById.get(id)!);

  for (const existing of input.existingEntities) {
    entitiesById.set(existing.entityId, existing);
    indexEntityKeys(existing);
  }

  const touchedSet = new Set<string>();
  const findMatchedEntity = (
    name: string,
    aliases: readonly string[],
    entityType: MemoryEntityType,
    externalId?: string,
  ): MemoryEntityRecord | undefined => {
    if (entityType === 'Person' && externalId) {
      const id = personByExternalId.get(externalId);
      return id ? entitiesById.get(id) : undefined;
    }
    const compatible = (entity: MemoryEntityRecord) => entity.entityType === entityType
      && (entityType !== 'Person' || !entity.externalId);
    const candidates = entitiesForKeys(keyToEntityIds, [name, ...aliases]).filter(compatible);
    if (candidates.length === 1) return candidates[0];
    if (entityType === 'Person' || candidates.length > 1) return undefined;

    const vectorHits = input.vectorCandidatesByName?.get(name) ?? [];
    for (const hit of vectorHits) {
      if (hit.score < 0.86) continue;
      const existing = entitiesById.get(hit.entityId);
      if (existing && compatible(existing)) {
        return existing;
      }
    }
    return undefined;
  };

  for (const rawEntity of input.extracted.entities) {
    const isPerson = rawEntity.entity_type === 'Person';
    const externalId = isPerson ? rawEntity.person_id?.trim() || undefined : undefined;
    const cleanName = isPerson ? normalizePersonName(rawEntity.canonical_name) || '成员' : rawEntity.canonical_name.trim();
    const cleanAliases = rawEntity.aliases.map(alias => isPerson ? normalizePersonName(alias) : alias).filter(alias => !isIdentityAlias(alias));
    const matched = findMatchedEntity(cleanName, cleanAliases, rawEntity.entity_type, externalId);
    let entityId: string;

    if (matched) {
      const mergedAliases = uniqueStrings([
        matched.canonicalName,
        ...matched.aliases,
        cleanName,
        ...cleanAliases,
      ]).filter(alias => !isIdentityAlias(alias) && normalizeEntityKey(alias) !== normalizeEntityKey(matched.canonicalName));

      const description =
        rawEntity.description.trim().length > matched.description.trim().length
          ? rawEntity.description.trim()
          : matched.description;

      const updated: MemoryEntityRecord = {
        ...matched,
        aliases: mergedAliases,
        description,
        lastBatchId: input.batchId,
        mentionCount: matched.mentionCount + 1,
        evidenceIds: uniqueStrings([...matched.evidenceIds, ...rawEntity.evidence_ids]),
        reason: rawEntity.reason.trim() || matched.reason,
        updatedAt: now,
      };
      entitiesById.set(updated.entityId, updated);
      indexEntityKeys(updated);
      entityId = updated.entityId;
    } else {
      entityId = `ent-${randomUUID().slice(0, 8)}`;
      const aliases = uniqueStrings(cleanAliases).filter(
        alias => normalizeEntityKey(alias) !== normalizeEntityKey(cleanName),
      );
      const created: MemoryEntityRecord = {
        entityId,
        runId: input.runId,
        canonicalName: cleanName,
        entityType: rawEntity.entity_type,
        externalId: externalId ?? null,
        aliases,
        description: rawEntity.description.trim(),
        firstBatchId: input.batchId,
        lastBatchId: input.batchId,
        mentionCount: 1,
        evidenceIds: uniqueStrings(rawEntity.evidence_ids),
        reason: rawEntity.reason.trim(),
        updatedAt: now,
      };
      entitiesById.set(entityId, created);
      indexEntityKeys(created);
    }
    indexKey(extractedByKey, rawEntity.canonical_name, entityId);
    indexKey(extractedByKey, cleanName, entityId);
    for (const alias of cleanAliases) indexKey(extractedByKey, alias, entityId);
    touchedSet.add(entityId);
  }

  const resolveOrCreateEndpoint = (name: string, evidenceIds: readonly string[], reason: string, externalId?: string | null): MemoryEntityRecord | undefined => {
    if (externalId) {
      const id = personByExternalId.get(externalId);
      if (id) return entitiesById.get(id);
      return undefined;
    }
    const fromBatch = entitiesForKeys(extractedByKey, [name]);
    const candidates = fromBatch.length > 0 ? fromBatch : entitiesForKeys(keyToEntityIds, [name]);
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      const evidenced = candidates.filter(e => evidenceIds.some(id => e.evidenceIds.includes(id)));
      return evidenced.length === 1 ? evidenced[0] : undefined;
    }

    const entityId = `ent-${randomUUID().slice(0, 8)}`;
    const created: MemoryEntityRecord = {
      entityId,
      runId: input.runId,
      canonicalName: name.trim(),
      entityType: 'Other',
      aliases: [],
      description: 'Auto-created from relation endpoint',
      firstBatchId: input.batchId,
      lastBatchId: input.batchId,
      mentionCount: 1,
      evidenceIds: uniqueStrings(evidenceIds),
      reason,
      updatedAt: now,
    };
    entitiesById.set(entityId, created);
    indexEntityKeys(created);
    touchedSet.add(entityId);
    return created;
  };

  const relationsByKey = new Map<string, MemoryRelationRecord>();
  const relationKey = (sourceId: string, predicate: string, targetId: string) =>
    `${sourceId}::${predicate.trim().toLowerCase()}::${targetId}`;

  for (const rel of input.existingRelations) {
    relationsByKey.set(relationKey(rel.sourceEntityId, rel.predicate, rel.targetEntityId), rel);
  }

  for (const rawRel of input.extracted.relations) {
    const source = resolveOrCreateEndpoint(rawRel.source, rawRel.evidence_ids, rawRel.reason, rawRel.source_person_id);
    const target = resolveOrCreateEndpoint(rawRel.target, rawRel.evidence_ids, rawRel.reason, rawRel.target_person_id);
    if (!source || !target || source.entityId === target.entityId) continue;

    const key = relationKey(source.entityId, rawRel.predicate, target.entityId);
    const existing = relationsByKey.get(key);
    if (existing) {
      const blendedConfidence = Math.min(
        0.99,
        Number((existing.confidence * 0.6 + rawRel.confidence * 0.4 + 0.05).toFixed(3)),
      );
      relationsByKey.set(key, {
        ...existing,
        confidence: blendedConfidence,
        weight: existing.weight + 1,
        lastBatchId: input.batchId,
        evidenceIds: uniqueStrings([...existing.evidenceIds, ...rawRel.evidence_ids]),
        reason: rawRel.reason.trim() || existing.reason,
        updatedAt: now,
      });
    } else {
      relationsByKey.set(key, {
        relationId: `rel-${randomUUID().slice(0, 8)}`,
        runId: input.runId,
        sourceEntityId: source.entityId,
        predicate: rawRel.predicate.trim(),
        targetEntityId: target.entityId,
        confidence: Number(Math.max(0.05, Math.min(0.99, rawRel.confidence)).toFixed(3)),
        weight: 1,
        firstBatchId: input.batchId,
        lastBatchId: input.batchId,
        evidenceIds: uniqueStrings(rawRel.evidence_ids),
        reason: rawRel.reason.trim(),
        updatedAt: now,
      });
    }
  }

  return {
    entities: [...entitiesById.values()],
    relations: [...relationsByKey.values()],
    touchedEntityIds: [...touchedSet],
  };
}
