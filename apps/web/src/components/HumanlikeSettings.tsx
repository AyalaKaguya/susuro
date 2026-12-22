'use client';

import { useId, useState } from 'react';
import { NumberField, SwitchField, TextField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { asBool, asNum, asStr, type PlainRecord } from '@/lib/use-config-editor';

interface HumanlikeFormValues {
  readonly enabled: boolean;
  readonly bot_name: string;
  readonly timezone_offset_hours: number;
  readonly decision_log_enabled: boolean;
  readonly coalesce_window_ms: number;
  readonly coalesce_max_wait_ms: number;
  readonly typing_base_pause_ms: number;
  readonly typing_jitter_ratio: string;
  readonly effort_bypass_enabled: boolean;
  readonly postprocess_enabled: boolean;
  readonly strip_trailing_period: boolean;
  readonly typo_rate: string;
  readonly few_shot_enabled: boolean;
  readonly few_shot_count: number;
  readonly auto_reaction_percent: number;
  readonly auto_reaction_cooldown_seconds: number;
  readonly busy_reaction_percent: number;
  readonly repeat_percent: number;
  readonly repeat_break_percent: number;
  readonly repeat_threshold: number;
  readonly repeat_window_seconds: number;
  readonly proactive_peek_enabled: boolean;
  readonly peek_heat_enter: number;
  readonly peek_heat_exit: number;
  readonly proactive_daily_budget: number;
  readonly proactive_cooldown_ms: number;
}

function toFloatValue(raw: unknown, fallback: number): string {
  return typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : String(fallback);
}

function buildValues(source: PlainRecord, fallback?: PlainRecord): HumanlikeFormValues {
  const merged = { ...(fallback ?? {}), ...source };
  return {
    enabled: asBool(merged.enabled, false),
    bot_name: asStr(merged.bot_name, '苏苏洛'),
    timezone_offset_hours: asNum(merged.timezone_offset_hours, 8) ?? 8,
    decision_log_enabled: asBool(merged.decision_log_enabled, true),
    coalesce_window_ms: asNum(merged.coalesce_window_ms, 2800) ?? 2800,
    coalesce_max_wait_ms: asNum(merged.coalesce_max_wait_ms, 6000) ?? 6000,
    typing_base_pause_ms: asNum(merged.typing_base_pause_ms, 2400) ?? 2400,
    typing_jitter_ratio: toFloatValue(merged.typing_jitter_ratio, 0.35),
    effort_bypass_enabled: asBool(merged.effort_bypass_enabled, true),
    postprocess_enabled: asBool(merged.postprocess_enabled, true),
    strip_trailing_period: asBool(merged.strip_trailing_period, true),
    typo_rate: toFloatValue(merged.typo_rate, 0.02),
    few_shot_enabled: asBool(merged.few_shot_enabled, true),
    few_shot_count: asNum(merged.few_shot_count, 6) ?? 6,
    auto_reaction_percent: asNum(merged.auto_reaction_percent, 20) ?? 20,
    auto_reaction_cooldown_seconds: asNum(merged.auto_reaction_cooldown_seconds, 60) ?? 60,
    busy_reaction_percent: asNum(merged.busy_reaction_percent, 20) ?? 20,
    repeat_percent: asNum(merged.repeat_percent, 50) ?? 50,
    repeat_break_percent: asNum(merged.repeat_break_percent, 50) ?? 50,
    repeat_threshold: asNum(merged.repeat_threshold, 3) ?? 3,
    repeat_window_seconds: asNum(merged.repeat_window_seconds, 60) ?? 60,
    proactive_peek_enabled: asBool(merged.proactive_peek_enabled, false),
    peek_heat_enter: asNum(merged.peek_heat_enter, 8) ?? 8,
    peek_heat_exit: asNum(merged.peek_heat_exit, 4) ?? 4,
    proactive_daily_budget: asNum(merged.proactive_daily_budget, 6) ?? 6,
    proactive_cooldown_ms: asNum(merged.proactive_cooldown_ms, 1_800_000) ?? 1_800_000,
  };
}

function DecimalInputField({
  label,
  helpText,
  value,
  step,
  min,
  max,
  invalid,
  onChange,
  onBlur,
}: {
  readonly label: string;
  readonly helpText: string;
  readonly value: string;
  readonly step: string;
  readonly min: number;
  readonly max: number;
  readonly invalid?: boolean;
  readonly onChange: (val: string) => void;
  readonly onBlur?: () => void;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        step={step}
        min={min}
        max={max}
        value={value}
        aria-invalid={invalid || undefined}
        aria-describedby={helpId}
        onBlur={onBlur}
        onChange={e => onChange(e.target.value)}
      />
      <p id={helpId} className="text-xs text-muted-foreground">{helpText}</p>
    </div>
  );
}

export function HumanlikeSettings({
  humanlike,
  inherited,
  path,
  updateFields,
}: {
  readonly humanlike: PlainRecord;
  readonly inherited?: PlainRecord;
  readonly path: readonly string[];
  readonly updateFields: (entries: readonly (readonly [readonly string[], unknown])[], immediate?: boolean) => void;
}) {
  const headingId = useId();
  const heatErrorId = useId();
  const isGroupScope = inherited !== undefined;
  const hasExplicitOverride = Object.keys(humanlike).length > 0;
  const savedOwnsOverride = !isGroupScope || hasExplicitOverride;
  const savedValues = buildValues(humanlike, inherited);

  const [ownsOverride, setOwnsOverride] = useState<boolean | null>(null);
  const [draft, setDraft] = useState<HumanlikeFormValues | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const activeOwns = ownsOverride ?? savedOwnsOverride;
  const values = draft ?? savedValues;

  const inheritedEnabled = asBool(inherited?.enabled, false);
  const effectiveShown = activeOwns ? values : buildValues({}, inherited);
  const changed = activeOwns !== savedOwnsOverride || (activeOwns && JSON.stringify(values) !== JSON.stringify(savedValues));

  const validateForm = (candidate: HumanlikeFormValues): string | null => {
    const jitter = Number(candidate.typing_jitter_ratio);
    const typo = Number(candidate.typo_rate);
    if (!candidate.bot_name.trim() || candidate.bot_name.trim().length > 32) {
      return '群内昵称需为 1–32 个字符。';
    }
    if (!Number.isFinite(jitter) || jitter < 0 || jitter > 0.8) {
      return '打字抖动比例需在 0 到 0.8 之间。';
    }
    if (!Number.isFinite(typo) || typo < 0 || typo > 0.1) {
      return '错字率需在 0 到 0.1 之间。';
    }
    if (candidate.coalesce_max_wait_ms < candidate.coalesce_window_ms) {
      return '合并最大等待时间不能小于合并防抖窗口。';
    }
    if (candidate.peek_heat_exit >= candidate.peek_heat_enter) {
      return '热点退出阈值（peek_heat_exit）必须小于进入阈值（peek_heat_enter），以形成滞回保护。';
    }
    return null;
  };

  const updatePatch = (patch: Partial<HumanlikeFormValues>) => {
    setSavedNotice(null);
    setValidationError(null);
    setDraft(prev => ({ ...(prev ?? savedValues), ...patch }));
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!changed) return;

    if (isGroupScope && !activeOwns) {
      updateFields([[path, undefined]], true);
      setDraft(null);
      setOwnsOverride(null);
      setValidationError(null);
      setSavedNotice('已清除本群独立覆盖，恢复继承全局拟人化配置。');
      return;
    }

    const err = validateForm(values);
    if (err) {
      setValidationError(err);
      return;
    }

    const payload = {
      enabled: values.enabled,
      bot_name: values.bot_name.trim(),
      timezone_offset_hours: values.timezone_offset_hours,
      decision_log_enabled: values.decision_log_enabled,
      coalesce_window_ms: values.coalesce_window_ms,
      coalesce_max_wait_ms: values.coalesce_max_wait_ms,
      typing_base_pause_ms: values.typing_base_pause_ms,
      typing_jitter_ratio: Number(values.typing_jitter_ratio),
      effort_bypass_enabled: values.effort_bypass_enabled,
      postprocess_enabled: values.postprocess_enabled,
      strip_trailing_period: values.strip_trailing_period,
      typo_rate: Number(values.typo_rate),
      few_shot_enabled: values.few_shot_enabled,
      few_shot_count: values.few_shot_count,
      auto_reaction_percent: values.auto_reaction_percent,
      auto_reaction_cooldown_seconds: values.auto_reaction_cooldown_seconds,
      busy_reaction_percent: values.busy_reaction_percent,
      repeat_percent: values.repeat_percent,
      repeat_break_percent: values.repeat_break_percent,
      repeat_threshold: values.repeat_threshold,
      repeat_window_seconds: values.repeat_window_seconds,
      proactive_peek_enabled: values.proactive_peek_enabled,
      peek_heat_enter: values.peek_heat_enter,
      peek_heat_exit: values.peek_heat_exit,
      proactive_daily_budget: values.proactive_daily_budget,
      proactive_cooldown_ms: values.proactive_cooldown_ms,
    };

    updateFields([[path, payload]], true);
    setDraft(null);
    setOwnsOverride(null);
    setValidationError(null);
    setSavedNotice(isGroupScope ? '已保存本群拟人化覆盖配置。' : '已保存全局拟人化配置。');
  };

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle id={headingId}>{isGroupScope ? '本群拟人化策略' : '全局拟人化配置'}</CardTitle>
          <CardDescription>
            设置群聊介入、回复节奏和出站后处理。拟人化选中的回合由主 Agent 处理。
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isGroupScope ? (
            <Badge variant={activeOwns ? 'secondary' : 'outline'}>
              {activeOwns ? '本群独立覆盖' : `继承全局（${inheritedEnabled ? '已开启' : '已关闭'}）`}
            </Badge>
          ) : (
            <Badge className={effectiveShown.enabled ? 'status-badge-ok' : ''}>
              {effectiveShown.enabled ? '全局已开启' : '全局已关闭'}
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent>
        <form aria-labelledby={headingId} className="space-y-5" onSubmit={handleSubmit}>
          {isGroupScope ? (
            <SwitchField
              label="覆盖全局拟人化配置（关闭则完全继承全局规则）"
              checked={activeOwns}
              onChange={next => {
                setSavedNotice(null);
                setValidationError(null);
                setOwnsOverride(next);
              }}
            />
          ) : null}

          <fieldset disabled={!activeOwns} className="space-y-5 disabled:opacity-70">
            <legend className="sr-only">拟人化核心参数</legend>

            <fieldset className="space-y-3 rounded-lg border p-4">
              <legend className="px-1 text-sm font-medium">1. 基础开关与身份</legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <SwitchField
                  label="enabled（启用拟人化）"
                  checked={effectiveShown.enabled}
                  onChange={enabled => updatePatch({ enabled })}
                />
                <SwitchField
                  label="decision_log_enabled"
                  checked={effectiveShown.decision_log_enabled}
                  onChange={decision_log_enabled => updatePatch({ decision_log_enabled })}
                />
                <TextField
                  label="bot_name（群内昵称）"
                  value={effectiveShown.bot_name}
                  placeholder="苏苏洛"
                  onChange={bot_name => updatePatch({ bot_name })}
                />
                <NumberField
                  label="timezone_offset_hours"
                  value={effectiveShown.timezone_offset_hours}
                  min={-12}
                  max={14}
                  onChange={v => updatePatch({ timezone_offset_hours: v ?? 8 })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-3 rounded-lg border p-4">
              <legend className="px-1 text-sm font-medium">2. 合并防抖与打字节奏</legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <NumberField
                  label="coalesce_window_ms"
                  value={effectiveShown.coalesce_window_ms}
                  min={0}
                  max={30000}
                  onChange={v => updatePatch({ coalesce_window_ms: v ?? 0 })}
                />
                <NumberField
                  label="coalesce_max_wait_ms"
                  value={effectiveShown.coalesce_max_wait_ms}
                  min={0}
                  max={60000}
                  onChange={v => updatePatch({ coalesce_max_wait_ms: v ?? 0 })}
                />
                <NumberField
                  label="typing_base_pause_ms"
                  value={effectiveShown.typing_base_pause_ms}
                  min={0}
                  max={30000}
                  onChange={v => updatePatch({ typing_base_pause_ms: v ?? 0 })}
                />
                <DecimalInputField
                  label="typing_jitter_ratio (0–0.8)"
                  helpText="停顿时长随机抖动幅度"
                  value={effectiveShown.typing_jitter_ratio}
                  step="0.05"
                  min={0}
                  max={0.8}
                  onBlur={() => setValidationError(validateForm(effectiveShown))}
                  onChange={typing_jitter_ratio => updatePatch({ typing_jitter_ratio })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-3 rounded-lg border p-4">
              <legend className="px-1 text-sm font-medium">3. 静默与回复后处理</legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <SwitchField
                  label="effort_bypass_enabled（允许 L0 概率静默）"
                  checked={effectiveShown.effort_bypass_enabled}
                  onChange={effort_bypass_enabled => updatePatch({ effort_bypass_enabled })}
                />
                <SwitchField
                  label="postprocess_enabled（出站去套话）"
                  checked={effectiveShown.postprocess_enabled}
                  onChange={postprocess_enabled => updatePatch({ postprocess_enabled })}
                />
                <SwitchField
                  label="strip_trailing_period（去句尾句号）"
                  checked={effectiveShown.strip_trailing_period}
                  onChange={strip_trailing_period => updatePatch({ strip_trailing_period })}
                />
                <SwitchField
                  label="few_shot_enabled（动态真人画风参考）"
                  checked={effectiveShown.few_shot_enabled}
                  onChange={few_shot_enabled => updatePatch({ few_shot_enabled })}
                />
                <NumberField
                  label="few_shot_count (0–12)"
                  value={effectiveShown.few_shot_count}
                  min={0}
                  max={12}
                  onChange={v => updatePatch({ few_shot_count: v ?? 0 })}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <DecimalInputField
                  label="typo_rate (0–0.1)"
                  helpText="同音错字注入概率（自动跳过 URL/代码/数字）"
                  value={effectiveShown.typo_rate}
                  step="0.01"
                  min={0}
                  max={0.1}
                  onBlur={() => setValidationError(validateForm(effectiveShown))}
                  onChange={typo_rate => updatePatch({ typo_rate })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-3 rounded-lg border p-4">
              <legend className="px-1 text-sm font-medium">4. 群聊贴表情</legend>
              <p className="text-xs leading-relaxed text-muted-foreground">
                群友自嘲犯迷糊时可用「㊗️」接“猪”的谐音梗，报喜时鼓掌，分享八卦时吃瓜。只对符合场景的群消息抽取，受贴表情权限与防火墙限制。
              </p>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <NumberField
                  label="主动贴表情（%）" value={effectiveShown.auto_reaction_percent}
                  min={0} max={100} onChange={v => updatePatch({ auto_reaction_percent: v ?? 20 })}
                />
                <NumberField
                  label="同群贴表情冷却（秒）" value={effectiveShown.auto_reaction_cooldown_seconds}
                  min={0} max={3600} onChange={v => updatePatch({ auto_reaction_cooldown_seconds: v ?? 60 })}
                />
                <NumberField
                  label="忙碌时贴「学习」（%）" value={effectiveShown.busy_reaction_percent}
                  min={0} max={100} onChange={v => updatePatch({ busy_reaction_percent: v ?? 20 })}
                />
              </div>
              <p className="text-xs text-muted-foreground">「学习」只在慢任务达到等待阈值时抽取一次，任务结束自动取消。需要开启异步提示。</p>
            </fieldset>

            <fieldset className="space-y-3 rounded-lg border p-4">
              <legend className="px-1 text-sm font-medium">5. 群聊复读</legend>
              <p className="text-xs leading-relaxed text-muted-foreground">
                至少两位群友连续发出相同消息才算复读。每串只抽一次跟读，第一条不同消息出现时独立抽取一次主对话。概率设为 0 可单独关闭。
              </p>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <NumberField
                  label="跟读（%）" value={effectiveShown.repeat_percent}
                  min={0} max={100} onChange={v => updatePatch({ repeat_percent: v ?? 50 })}
                />
                <NumberField
                  label="打断后触发主对话（%）" value={effectiveShown.repeat_break_percent}
                  min={0} max={100} onChange={v => updatePatch({ repeat_break_percent: v ?? 50 })}
                />
                <NumberField
                  label="连续相同消息数（条）" value={effectiveShown.repeat_threshold}
                  min={2} max={20} onChange={v => updatePatch({ repeat_threshold: v ?? 3 })}
                />
                <NumberField
                  label="相邻消息最大间隔（秒）" value={effectiveShown.repeat_window_seconds}
                  min={1} max={600} onChange={v => updatePatch({ repeat_window_seconds: v ?? 60 })}
                />
              </div>
            </fieldset>

            <fieldset className="space-y-3 rounded-lg border p-4">
              <legend className="px-1 text-sm font-medium">6. 主动看一眼（滞回阈值与预算护栏）</legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <SwitchField
                  label="proactive_peek_enabled"
                  checked={effectiveShown.proactive_peek_enabled}
                  onChange={proactive_peek_enabled => updatePatch({ proactive_peek_enabled })}
                />
                <NumberField
                  label="peek_heat_enter"
                  value={effectiveShown.peek_heat_enter}
                  min={2}
                  max={500}
                  onChange={v => updatePatch({ peek_heat_enter: v ?? 8 })}
                />
                <NumberField
                  label="peek_heat_exit"
                  value={effectiveShown.peek_heat_exit}
                  min={1}
                  max={500}
                  onChange={v => updatePatch({ peek_heat_exit: v ?? 4 })}
                />
                <NumberField
                  label="proactive_daily_budget"
                  value={effectiveShown.proactive_daily_budget}
                  min={0}
                  max={100}
                  onChange={v => updatePatch({ proactive_daily_budget: v ?? 6 })}
                />
                <NumberField
                  label="proactive_cooldown_ms"
                  value={effectiveShown.proactive_cooldown_ms}
                  min={10000}
                  max={86400000}
                  onChange={v => updatePatch({ proactive_cooldown_ms: v ?? 1800000 })}
                />
              </div>
              <p id={heatErrorId} className="text-xs text-muted-foreground">
                热度 = 5 分钟消息数 × 活跃人数，从下往上穿过 peek_heat_enter 触发一次，回落到 peek_heat_exit 以下重新武装。
              </p>
            </fieldset>
          </fieldset>

          {validationError ? (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{validationError}</AlertDescription>
            </Alert>
          ) : null}

          {savedNotice ? (
            <Alert role="status">
              <AlertDescription>{savedNotice}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={!changed}>
              {isGroupScope ? '保存本群拟人化设置' : '保存全局拟人化设置'}
            </Button>
            {changed ? (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setDraft(null);
                  setOwnsOverride(null);
                  setValidationError(null);
                  setSavedNotice(null);
                }}
              >
                放弃更改
              </Button>
            ) : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
