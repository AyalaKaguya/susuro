import { randomUUID } from 'node:crypto';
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
  const keyToEntityId = new Map<string, string>();

  const indexEntityKeys = (entity: MemoryEntityRecord) => {
    keyToEntityId.set(normalizeEntityKey(entity.canonicalName), entity.entityId);
    for (const alias of entity.aliases) {
      const k = normalizeEntityKey(alias);
      if (k) keyToEntityId.set(k, entity.entityId);
    }
  };

  for (const existing of input.existingEntities) {
    entitiesById.set(existing.entityId, existing);
    indexEntityKeys(existing);
  }

  const touchedSet = new Set<string>();
  const findMatchedEntity = (
    name: string,
    aliases: readonly string[],
    entityType: MemoryEntityType,
  ): MemoryEntityRecord | undefined => {
    const candidates = [name, ...aliases];
    for (const candidate of candidates) {
      const key = normalizeEntityKey(candidate);
      const id = keyToEntityId.get(key);
      if (id && entitiesById.has(id)) {
        return entitiesById.get(id);
      }
    }

    const vectorHits = input.vectorCandidatesByName?.get(name) ?? [];
    for (const hit of vectorHits) {
      if (hit.score < 0.86) continue;
      const existing = entitiesById.get(hit.entityId);
      if (existing && existing.entityType === entityType) {
        return existing;
      }
    }
    return undefined;
  };

  for (const rawEntity of input.extracted.entities) {
    const cleanName = rawEntity.canonical_name.trim();
    const matched = findMatchedEntity(cleanName, rawEntity.aliases, rawEntity.entity_type);

    if (matched) {
      const mergedAliases = uniqueStrings([
        matched.canonicalName,
        ...matched.aliases,
        cleanName,
        ...rawEntity.aliases,
      ]).filter(alias => normalizeEntityKey(alias) !== normalizeEntityKey(matched.canonicalName));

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
      touchedSet.add(updated.entityId);
    } else {
      const entityId = `ent-${randomUUID().slice(0, 8)}`;
      const aliases = uniqueStrings(rawEntity.aliases).filter(
        alias => normalizeEntityKey(alias) !== normalizeEntityKey(cleanName),
      );
      const created: MemoryEntityRecord = {
        entityId,
        runId: input.runId,
        canonicalName: cleanName,
        entityType: rawEntity.entity_type,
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
      touchedSet.add(entityId);
    }
  }

  const resolveOrCreateEndpoint = (name: string, evidenceIds: readonly string[], reason: string): MemoryEntityRecord => {
    const existing = findMatchedEntity(name, [], 'Other')
      ?? (() => {
        const key = normalizeEntityKey(name);
        const id = keyToEntityId.get(key);
        return id ? entitiesById.get(id) : undefined;
      })();
    if (existing) return existing;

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
    const source = resolveOrCreateEndpoint(rawRel.source, rawRel.evidence_ids, rawRel.reason);
    const target = resolveOrCreateEndpoint(rawRel.target, rawRel.evidence_ids, rawRel.reason);
    if (source.entityId === target.entityId) continue;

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
