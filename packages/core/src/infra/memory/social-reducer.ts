import { randomUUID } from 'node:crypto';
import { normalizePersonName } from './identities.js';
import type {
  MemoryProfileDiffRecord,
  MemoryProfileSnapshotRecord,
  MemorySlangDiffRecord,
  MemorySlangEntryRecord,
  SocialStageOutput,
} from './types.js';

function mergeStrings(a: readonly string[], b: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of [...a, ...b]) {
    const clean = s.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function applySocialDiffs(input: {
  readonly runId: string;
  readonly batchId: string;
  readonly currentProfiles: readonly MemoryProfileSnapshotRecord[];
  readonly currentSlang: readonly MemorySlangEntryRecord[];
  readonly extracted: SocialStageOutput;
}): {
  readonly profileDiffs: MemoryProfileDiffRecord[];
  readonly profileSnapshots: MemoryProfileSnapshotRecord[];
  readonly slangDiffs: MemorySlangDiffRecord[];
  readonly slangEntries: MemorySlangEntryRecord[];
} {
  const now = new Date().toISOString();
  const profileMap = new Map<string, MemoryProfileSnapshotRecord>();
  const profileKey = (personId: string, field: string) =>
    `${personId.trim()}::${field.trim().toLowerCase()}`;

  for (const snap of input.currentProfiles) {
    profileMap.set(profileKey(snap.personId, snap.field), snap);
  }

  const profileDiffs: MemoryProfileDiffRecord[] = [];
  for (const diff of input.extracted.profile_diffs) {
    const personId = diff.person_id.trim();
    if (!personId || personId === 'unknown') continue;
    const key = profileKey(personId, diff.field);
    const existing = profileMap.get(key);
    const personName = normalizePersonName(diff.person_name) || (existing && normalizePersonName(existing.personName)) || '成员';
    const actualOld = existing ? existing.value : diff.old_value ?? null;
    const newValue = diff.op === 'remove' ? null : (diff.new_value ?? null);

    let effectiveOp = diff.op;
    if (diff.op === 'add' && existing) {
      effectiveOp = 'update';
    } else if (diff.op === 'update' && !existing && newValue !== null) {
      effectiveOp = 'add';
    }

    if (effectiveOp === 'remove') {
      if (!existing && actualOld === null) continue;
      profileMap.delete(key);
      profileDiffs.push({
        id: `pdiff-${randomUUID().slice(0, 8)}`,
        runId: input.runId,
        batchId: input.batchId,
        personId,
        personName,
        field: diff.field,
        op: 'remove',
        oldValue: actualOld,
        newValue: null,
        evidenceIds: mergeStrings(diff.evidence_ids, []),
        reason: diff.reason,
        createdAt: now,
      });
      continue;
    }

    if (!newValue) continue;
    if (existing && existing.value === newValue) {
      // Refresh evidence pointer without creating a noisy no-op diff
      profileMap.set(key, {
        ...existing,
        personName,
        lastBatchId: input.batchId,
        evidenceIds: mergeStrings(existing.evidenceIds, diff.evidence_ids),
        updatedAt: now,
      });
      continue;
    }

    profileMap.set(key, {
      runId: input.runId,
      personId,
      personName,
      field: diff.field,
      value: newValue,
      lastBatchId: input.batchId,
      evidenceIds: mergeStrings(existing?.evidenceIds ?? [], diff.evidence_ids),
      updatedAt: now,
    });

    profileDiffs.push({
      id: `pdiff-${randomUUID().slice(0, 8)}`,
      runId: input.runId,
      batchId: input.batchId,
      personId,
      personName,
      field: diff.field,
      op: effectiveOp,
      oldValue: actualOld,
      newValue,
      evidenceIds: mergeStrings(diff.evidence_ids, []),
      reason: diff.reason,
      createdAt: now,
    });
  }

  const slangMap = new Map<string, MemorySlangEntryRecord>();
  const slangKey = (term: string) => term.trim().toLowerCase();
  for (const entry of input.currentSlang) {
    slangMap.set(slangKey(entry.term), entry);
  }

  const slangDiffs: MemorySlangDiffRecord[] = [];
  for (const diff of input.extracted.slang_diffs) {
    const key = slangKey(diff.term);
    const existing = slangMap.get(key);
    const actualOld = existing ? existing.meaning : diff.old_meaning ?? null;
    const newMeaning = diff.op === 'remove' ? null : (diff.new_meaning ?? null);

    let effectiveOp = diff.op;
    if (diff.op === 'add' && existing) {
      effectiveOp = 'update';
    } else if (diff.op === 'update' && !existing && newMeaning !== null) {
      effectiveOp = 'add';
    }

    if (effectiveOp === 'remove') {
      if (!existing && actualOld === null) continue;
      slangMap.delete(key);
      slangDiffs.push({
        id: `sdiff-${randomUUID().slice(0, 8)}`,
        runId: input.runId,
        batchId: input.batchId,
        term: existing?.term ?? diff.term,
        op: 'remove',
        oldMeaning: actualOld,
        newMeaning: null,
        examples: mergeStrings([], diff.examples),
        evidenceIds: mergeStrings(diff.evidence_ids, []),
        reason: diff.reason,
        createdAt: now,
      });
      continue;
    }

    if (!newMeaning) continue;
    if (existing && existing.meaning === newMeaning) {
      slangMap.set(key, {
        ...existing,
        examples: mergeStrings(existing.examples, diff.examples).slice(0, 6),
        lastBatchId: input.batchId,
        evidenceIds: mergeStrings(existing.evidenceIds, diff.evidence_ids),
        updatedAt: now,
      });
      continue;
    }

    slangMap.set(key, {
      runId: input.runId,
      term: existing?.term ?? diff.term,
      meaning: newMeaning,
      examples: mergeStrings(existing?.examples ?? [], diff.examples).slice(0, 6),
      firstBatchId: existing?.firstBatchId ?? input.batchId,
      lastBatchId: input.batchId,
      evidenceIds: mergeStrings(existing?.evidenceIds ?? [], diff.evidence_ids),
      updatedAt: now,
    });

    slangDiffs.push({
      id: `sdiff-${randomUUID().slice(0, 8)}`,
      runId: input.runId,
      batchId: input.batchId,
      term: existing?.term ?? diff.term,
      op: effectiveOp,
      oldMeaning: actualOld,
      newMeaning,
      examples: mergeStrings([], diff.examples),
      evidenceIds: mergeStrings(diff.evidence_ids, []),
      reason: diff.reason,
      createdAt: now,
    });
  }

  return {
    profileDiffs,
    profileSnapshots: [...profileMap.values()],
    slangDiffs,
    slangEntries: [...slangMap.values()],
  };
}
