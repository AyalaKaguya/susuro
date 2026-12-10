export type ScheduledTaskMode = 'reminder' | 'agent_turn';

export interface ScheduledTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly dueAt: number | null;
  readonly status: string;
  readonly mode?: ScheduledTaskMode;
  readonly prompt?: string | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string;
  readonly runCount?: number;
  readonly maxRuns?: number | null;
  readonly lastRunAt?: number | null;
}

export interface AdminScheduledTaskSummary extends ScheduledTaskSummary {
  readonly userId: number;
}

export interface ScheduleTaskInput {
  readonly id?: string;
  readonly title: string;
  readonly dueAt: number;
  readonly mode?: ScheduledTaskMode;
  readonly prompt?: string | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string;
  readonly maxRuns?: number | null;
}

export interface ScheduledTaskHooks {
  enabled(scopeId: string): boolean;
  list(scopeId: string, userId: number): readonly ScheduledTaskSummary[] | Promise<readonly ScheduledTaskSummary[]>;
  schedule(scopeId: string, userId: number, input: ScheduleTaskInput): ScheduledTaskSummary | null | Promise<ScheduledTaskSummary | null>;
  cancel(scopeId: string, userId: number, id: string): ScheduledTaskSummary | null | Promise<ScheduledTaskSummary | null>;
  listAllInScope?(scopeId: string): readonly AdminScheduledTaskSummary[] | Promise<readonly AdminScheduledTaskSummary[]>;
  cancelAnyInScope?(scopeId: string, id: string): AdminScheduledTaskSummary | null | Promise<AdminScheduledTaskSummary | null>;
}

export interface ScheduledTaskWake {
  readonly id: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number | null;
  readonly expiresAt?: number;
  readonly mode?: ScheduledTaskMode;
  readonly prompt?: string | null;
  readonly cronExpr?: string | null;
  readonly timezone?: string;
  readonly runCount?: number;
}

export type ScheduledTaskWakeResult = 'sent' | 'skipped' | 'unavailable' | 'uncertain';
