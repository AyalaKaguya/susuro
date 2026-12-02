export interface ScheduledTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly dueAt: number | null;
  readonly status: string;
}

export interface ScheduleTaskInput {
  readonly id?: string;
  readonly title: string;
  readonly dueAt: number;
  readonly claimToken?: string;
}

export interface ScheduledTaskHooks {
  enabled(scopeId: string): boolean;
  list(scopeId: string, userId: number): readonly ScheduledTaskSummary[] | Promise<readonly ScheduledTaskSummary[]>;
  schedule(scopeId: string, userId: number, input: ScheduleTaskInput): ScheduledTaskSummary | null | Promise<ScheduledTaskSummary | null>;
  cancel(scopeId: string, userId: number, id: string): ScheduledTaskSummary | null | Promise<ScheduledTaskSummary | null>;
}

export interface ScheduledTaskWake {
  readonly kind: 'candidate' | 'due';
  readonly id: string;
  readonly scopeId: string;
  readonly userId: number;
  readonly title: string;
  readonly dueAt: number | null;
  readonly expiresAt?: number;
  readonly evidence?: string;
  readonly claimToken?: string;
}

export type ScheduledTaskWakeResult = 'sent' | 'handled' | 'skipped' | 'unavailable' | 'uncertain';
