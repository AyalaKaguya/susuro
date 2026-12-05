import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import type {
  HumanlikeBypassCounts,
  HumanlikeDecisionRow,
  HumanlikeDecisionsResponse,
  HumanlikeScopeStatusItem,
  HumanlikeStatusResponse,
} from '@susuro/contracts';
import { STYLE_PROFILES } from '@susuro/core';
import { SusuroRuntimeService } from './susuro-runtime.service.js';

const DECISION_FILE_RE = /^humanlike-(\d{4}-\d{2}-\d{2})\.jsonl$/u;

function emptyCounts(): { total: number; l0_drop: number; l1_pool: number; l2_fast_reply: number; none: number } {
  return { total: 0, l0_drop: 0, l1_pool: 0, l2_fast_reply: 0, none: 0 };
}

function addBypass(
  counts: { total: number; l0_drop: number; l1_pool: number; l2_fast_reply: number; none: number },
  bypass: string,
): void {
  counts.total += 1;
  if (bypass === 'l0_drop') counts.l0_drop += 1;
  else if (bypass === 'l1_pool') counts.l1_pool += 1;
  else if (bypass === 'l2_fast_reply') counts.l2_fast_reply += 1;
  else counts.none += 1;
}

function normalizeRow(raw: Record<string, unknown>): HumanlikeDecisionRow | null {
  if (typeof raw.ts !== 'number' || typeof raw.scopeId !== 'string') return null;
  const bypassRaw = typeof raw.bypass === 'string' ? raw.bypass : 'none';
  const bypass: HumanlikeDecisionRow['bypass'] = (
    bypassRaw === 'l0_drop' || bypassRaw === 'l1_pool' || bypassRaw === 'l2_fast_reply' || bypassRaw === 'none'
  )
    ? bypassRaw
    : 'none';

  return {
    ts: raw.ts,
    scopeId: raw.scopeId,
    seed: typeof raw.seed === 'string' ? raw.seed : '',
    triggerMode: typeof raw.triggerMode === 'string' ? raw.triggerMode : 'unknown',
    mode: typeof raw.mode === 'string' ? raw.mode : 'lurking',
    style: typeof raw.style === 'string' ? raw.style : 'casual',
    effort: typeof raw.effort === 'string' ? raw.effort : 'L3',
    intention: typeof raw.intention === 'string' ? raw.intention : null,
    utility: typeof raw.utility === 'number' && Number.isFinite(raw.utility) ? raw.utility : null,
    bypass,
    delayMs: typeof raw.delayMs === 'number' && Number.isFinite(raw.delayMs) ? raw.delayMs : 0,
    ...(typeof raw.note === 'string' && raw.note ? { note: raw.note } : {}),
  };
}

@Injectable()
export class HumanlikeConsoleService {
  constructor(
    @Inject(SusuroRuntimeService)
    private readonly runtime: SusuroRuntimeService,
  ) {}

  async getStatus(): Promise<HumanlikeStatusResponse> {
    const cfg = this.runtime.configService.get();
    const scopeIds = Array.from(new Set([
      ...cfg.qq.groupIds.map(id => String(id)),
      ...Object.keys(cfg.groups).filter(id => /^[1-9]\d*$/u.test(id)),
    ]));

    const now = Date.now();
    const dirGroups = new Map(
      this.runtime.directory.listGroups(cfg).map(g => [String(g.groupId), g.groupName]),
    );
    const scopes: HumanlikeScopeStatusItem[] = [];
    for (const scopeId of scopeIds) {
      const effective = this.runtime.configService.getEffectiveGroupConfig(scopeId);
      const hl = effective.humanlike;
      const state = await this.runtime.humanlike.states.readOrHydrateSnapshot(scopeId, now, hl.timezoneOffsetHours);
      const roster = this.runtime.awareness.roster.getRoster(scopeId);
      const styleProfile = STYLE_PROFILES[state.styleCluster] ?? STYLE_PROFILES.casual;

      scopes.push({
        scopeId,
        groupName: roster?.groupName ?? dirGroups.get(scopeId) ?? null,
        enabled: hl.enabled,
        hasGroupOverride: cfg.groups[scopeId]?.humanlike !== undefined,
        proactivePeekEnabled: hl.proactivePeekEnabled,
        mode: state.mode,
        styleCluster: state.styleCluster,
        styleLabel: styleProfile.label,
        energy: Number(state.energy.toFixed(2)),
        valence: Number(state.valence.toFixed(2)),
        socialBattery: Number(state.socialBattery.toFixed(2)),
        proactiveCountToday: state.proactiveCountToday,
        proactiveDailyBudget: hl.proactiveDailyBudget,
        peekArmed: state.peekArmed,
        lastSpokeAt: state.lastSpokeAt,
      });
    }

    const todayKey = new Date(now).toISOString().slice(0, 10);
    const todayDecisions = await this.readDecisions({ date: todayKey, limit: 500 });

    return {
      asOf: now,
      globalEnabled: cfg.humanlike.enabled,
      botName: cfg.humanlike.botName,
      fastReplyModel: cfg.gatewayModels.fast_reply?.model ?? null,
      fastReplyProvider: cfg.gatewayModels.fast_reply?.provider ?? null,
      decisionFallbackModel: cfg.gatewayModels.decision?.model ?? null,
      enabledGroupCount: scopes.filter(item => item.enabled).length,
      totalGroupCount: scopes.length,
      todaySummary: todayDecisions.selectedDate === todayKey ? todayDecisions.summary : emptyCounts(),
      scopes,
    };
  }

  async readDecisions(query: {
    readonly date?: string;
    readonly scopeId?: string;
    readonly bypass?: string;
    readonly effort?: string;
    readonly limit?: number;
  } = {}): Promise<HumanlikeDecisionsResponse> {
    const auditDir = this.runtime.configService.get().permissions.auditDir;
    let dirNames: string[];
    try {
      dirNames = await readdir(auditDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { availableDates: [], selectedDate: null, summary: emptyCounts(), items: [] };
      }
      throw error;
    }

    const availableDates = dirNames
      .map(name => DECISION_FILE_RE.exec(name)?.[1])
      .filter((day): day is string => Boolean(day))
      .sort()
      .reverse();

    const selectedDate = query.date && /^\d{4}-\d{2}-\d{2}$/u.test(query.date) && availableDates.includes(query.date)
      ? query.date
      : query.date
        ? null
        : (availableDates[0] ?? null);

    if (!selectedDate) {
      return { availableDates, selectedDate: null, summary: emptyCounts(), items: [] };
    }

    const limit = Math.max(1, Math.min(500, Math.trunc(Number(query.limit ?? 100)) || 100));
    const scopeFilter = query.scopeId?.trim() || undefined;
    const bypassFilter = query.bypass?.trim() || undefined;
    const effortFilter = query.effort?.trim() || undefined;

    const summary = emptyCounts();
    const items: HumanlikeDecisionRow[] = [];
    const filePath = path.join(auditDir, `humanlike-${selectedDate}.jsonl`);
    const fh = await open(filePath, 'r');

    const consumeLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      try {
        const parsed = normalizeRow(JSON.parse(trimmed) as Record<string, unknown>);
        if (!parsed) return;
        if (scopeFilter && parsed.scopeId !== scopeFilter) return;
        if (bypassFilter && parsed.bypass !== bypassFilter) return;
        if (effortFilter && parsed.effort !== effortFilter) return;
        addBypass(summary, parsed.bypass);
        if (items.length < limit) {
          items.push(parsed);
        }
      } catch {
        // skip malformed lines
      }
    };

    try {
      const { size } = await fh.stat();
      const chunkSize = 64 * 1024;
      let position = size;
      let trailing = '';
      while (position > 0 && summary.total < 5000) {
        const readSize = Math.min(chunkSize, position);
        position -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, position);
        const text = buf.subarray(0, bytesRead).toString('utf8') + trailing;
        const lines = text.split('\n');
        trailing = position > 0 ? (lines.shift() ?? '') : '';
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          consumeLine(lines[i]!);
        }
      }
      if (trailing.trim()) {
        consumeLine(trailing);
      }
    } finally {
      await fh.close();
    }

    return {
      availableDates,
      selectedDate,
      summary: summary satisfies HumanlikeBypassCounts,
      items,
    };
  }
}
