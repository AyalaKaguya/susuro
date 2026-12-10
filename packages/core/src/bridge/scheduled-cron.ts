export const DEFAULT_SCHEDULED_TIMEZONE = 'Asia/Shanghai';
export const MIN_CRON_INTERVAL_MS = 5 * 60_000;
const MAX_CRON_LOOKAHEAD_MS = 4 * 366 * 24 * 60 * 60_000;

const CRON_ALIASES: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ParsedCronExpression {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

export type ScheduledScopeTarget =
  | { readonly kind: 'group'; readonly groupId: number }
  | { readonly kind: 'private'; readonly userId: number };

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getTimezoneFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (formatterCache.size > 64) formatterCache.clear();
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

/**
 * Parse a bridge scopeId into a group or private target.
 */
export function parseScheduledScope(scopeId: string): ScheduledScopeTarget | null {
  if (/^[1-9]\d*$/u.test(scopeId)) {
    const groupId = Number(scopeId);
    return Number.isSafeInteger(groupId) && groupId > 0 ? { kind: 'group', groupId } : null;
  }
  const privMatch = scopeId.match(/^private:([1-9]\d*)$/u);
  if (privMatch?.[1]) {
    const userId = Number(privMatch[1]);
    return Number.isSafeInteger(userId) && userId > 0 ? { kind: 'private', userId } : null;
  }
  return null;
}

/**
 * Validate an IANA timezone name or UTC offset identifier accepted by Intl.DateTimeFormat.
 */
export function isValidTimeZone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    getTimezoneFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize cron aliases and whitespace into a canonical 5-field expression.
 */
export function normalizeCronExpression(raw: string): string {
  const compact = raw.trim().replace(/\s+/gu, ' ');
  const alias = CRON_ALIASES[compact.toLowerCase()];
  return alias ?? compact;
}

function parseFieldValue(token: string, min: number, max: number, normalizeValue?: (n: number) => number): number {
  if (!/^\d+$/u.test(token)) throw new Error(`Invalid cron token: ${token}`);
  const raw = Number(token);
  if (!Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new Error(`Cron value ${token} out of range [${min}, ${max}]`);
  }
  return normalizeValue ? normalizeValue(raw) : raw;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  normalizeValue?: (n: number) => number,
): { readonly values: Set<number>; readonly isWildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) throw new Error('Empty cron field');
  const isWildcard = trimmed === '*';
  const values = new Set<number>();

  for (const part of trimmed.split(',')) {
    const slashParts = part.split('/');
    if (slashParts.length > 2) throw new Error(`Invalid cron step expression: ${part}`);
    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/u.test(stepPart)) throw new Error(`Invalid cron step: ${stepPart}`);
      step = Number(stepPart);
      if (!Number.isSafeInteger(step) || step <= 0 || step > max) {
        throw new Error(`Cron step ${stepPart} out of range`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) throw new Error(`Invalid cron range: ${rangePart}`);
      start = parseFieldValue(bounds[0]!, min, max);
      end = parseFieldValue(bounds[1]!, min, max);
      if (start > end) throw new Error(`Cron range start > end: ${rangePart}`);
    } else {
      const single = parseFieldValue(rangePart, min, max);
      if (stepPart !== undefined) {
        start = single;
        end = max;
      } else {
        values.add(normalizeValue ? normalizeValue(single) : single);
        continue;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v);
    }
  }

  if (values.size === 0) throw new Error(`Cron field produced no values: ${field}`);
  return { values, isWildcard };
}

/**
 * Parse a standard 5-field cron expression (`minute hour dom month dow`).
 */
export function parseCronExpression(rawExpr: string): ParsedCronExpression {
  const normalized = normalizeCronExpression(rawExpr);
  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周），或使用 @hourly/@daily/@weekly/@monthly');
  }
  const minute = parseCronField(fields[0]!, 0, 59);
  const hour = parseCronField(fields[1]!, 0, 23);
  const dom = parseCronField(fields[2]!, 1, 31);
  const month = parseCronField(fields[3]!, 1, 12);
  const dow = parseCronField(fields[4]!, 0, 7, v => (v === 7 ? 0 : v));
  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

interface LocalTimeParts {
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly weekday: number;
}

function getLocalParts(utcMs: number, fmt: Intl.DateTimeFormat): LocalTimeParts {
  const parts = fmt.formatToParts(new Date(utcMs));
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'weekday':
        weekday = WEEKDAY_MAP[part.value] ?? 0;
        break;
      default:
        break;
    }
  }
  return { month, day, hour, minute, weekday };
}

function matchesDay(parsed: ParsedCronExpression, parts: LocalTimeParts): boolean {
  const domMatch = parsed.daysOfMonth.has(parts.day);
  const dowMatch = parsed.daysOfWeek.has(parts.weekday);
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Compute the next UTC epoch millisecond strictly after `afterMs` matching a cron schedule in `timezone`.
 */
export function computeNextCronRun(
  cronExpr: string,
  timezone = DEFAULT_SCHEDULED_TIMEZONE,
  afterMs = Date.now(),
): number | null {
  if (!isValidTimeZone(timezone)) return null;
  let parsed: ParsedCronExpression;
  try {
    parsed = parseCronExpression(cronExpr);
  } catch {
    return null;
  }

  const fmt = getTimezoneFormatter(timezone.trim());
  let ts = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const maxTs = ts + MAX_CRON_LOOKAHEAD_MS;

  while (ts <= maxTs) {
    const parts = getLocalParts(ts, fmt);
    if (!parsed.months.has(parts.month) || !matchesDay(parsed, parts)) {
      if (parts.hour < 20) {
        const jumpMin = Math.max(1, (20 - parts.hour) * 60 - parts.minute);
        ts += jumpMin * 60_000;
      } else if (parts.hour < 23 || parts.minute < 50) {
        const targetMinute = parts.hour === 23 ? 50 : 50;
        const jumpMin = parts.hour < 23
          ? Math.max(1, (23 - parts.hour) * 60 - parts.minute + 50)
          : Math.max(1, targetMinute - parts.minute);
        ts += jumpMin * 60_000;
      } else {
        ts += 60_000;
      }
      continue;
    }

    if (!parsed.hours.has(parts.hour)) {
      if (parts.minute < 50) {
        ts += (50 - parts.minute) * 60_000;
      } else {
        ts += 60_000;
      }
      continue;
    }

    if (parsed.minutes.has(parts.minute)) {
      return ts;
    }
    ts += 60_000;
  }
  return null;
}

/**
 * Validate cron syntax, timezone validity, existence of a future trigger, and the minimum 5-minute cadence floor.
 */
export function validateCronSchedule(
  rawCronExpr: string,
  rawTimezone = DEFAULT_SCHEDULED_TIMEZONE,
  now = Date.now(),
):
  | { readonly ok: true; readonly cronExpr: string; readonly timezone: string; readonly nextRunAt: number }
  | { readonly ok: false; readonly error: string } {
  const timezone = rawTimezone.trim() || DEFAULT_SCHEDULED_TIMEZONE;
  if (!isValidTimeZone(timezone)) {
    return { ok: false, error: `无效时区：${timezone}（请使用 IANA 时区名，如 Asia/Shanghai）` };
  }
  const cronExpr = normalizeCronExpression(rawCronExpr);
  try {
    parseCronExpression(cronExpr);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Cron 表达式无效' };
  }
  const next1 = computeNextCronRun(cronExpr, timezone, now);
  if (next1 === null) {
    return { ok: false, error: '该 Cron 表达式在未来 4 年内没有可触发的时间点' };
  }
  const next2 = computeNextCronRun(cronExpr, timezone, next1);
  if (next2 !== null && next2 - next1 < MIN_CRON_INTERVAL_MS) {
    return { ok: false, error: '周期任务最小触发间隔为 5 分钟，请调大 Cron 间隔' };
  }
  return { ok: true, cronExpr, timezone, nextRunAt: next1 };
}
