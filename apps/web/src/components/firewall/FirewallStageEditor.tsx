'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { FirewallStageId, FirewallStageStatus } from '@susuro/contracts';
import { ListField, NumberField, SelectField, SwitchField, TextField } from '@/components/ConfigFields';
import { DirectoryPicker } from '@/components/firewall/DirectoryPicker';
import { GroupPromptEditor } from '@/components/firewall/GroupPromptEditor';
import { Button } from '@/components/ui/button';
import { asObj } from '@/lib/use-config-editor';

type PlainRecord = Record<string, unknown>;

function asBool(val: unknown, fallback = false): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function asNum(val: unknown, fallback = 0): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function asStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function asArr<T extends string | number>(val: unknown): T[] {
  return Array.isArray(val) ? (val as T[]) : [];
}

interface RegexRuleRow {
  readonly pattern: string;
  readonly replacement: string;
}

function patternError(pattern: string): string | undefined {
  if (!pattern) return '请输入正则表达式';
  try {
    new RegExp(pattern, 'giu');
  } catch {
    return '正则表达式无效';
  }
}

function RegexRulesField({
  label,
  value,
  rewrite = false,
  onSave,
}: {
  readonly label: string;
  readonly value: unknown;
  readonly rewrite?: boolean;
  readonly onSave: (value: string[] | RegexRuleRow[]) => void;
}) {
  const [draft, setDraft] = useState<RegexRuleRow[] | null>(null);
  const savedRows = Array.isArray(value) ? value.map(row => {
    const rule = asObj(row);
    return rewrite
      ? { pattern: asStr(rule.pattern), replacement: asStr(rule.replacement) }
      : { pattern: asStr(row), replacement: '' };
  }) : [];
  const rows = draft ?? savedRows;
  const errors = rows.map(row => patternError(row.pattern));
  const changed = draft !== null && JSON.stringify(draft) !== JSON.stringify(savedRows);

  const updateRow = (index: number, patch: Partial<RegexRuleRow>) => {
    setDraft(rows.map((row, position) => position === index ? { ...row, ...patch } : row));
  };

  const moveRow = (from: number, to: number) => {
    const row = rows[from];
    const other = rows[to];
    if (!row || !other) return;
    const next = rows.slice();
    next[from] = other;
    next[to] = row;
    setDraft(next);
  };

  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-border p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      {rewrite ? (
        <p className="text-xs text-muted-foreground">按列表顺序执行。替换内容按原样使用，留空会删除命中的文本。</p>
      ) : null}
      {rows.map((row, index) => (
        <div key={index} className="space-y-2 rounded-lg border border-border p-3">
          <div className={rewrite ? 'grid gap-3 sm:grid-cols-2' : undefined}>
            <TextField
              label={`规则 ${index + 1} 正则表达式`}
              value={row.pattern}
              multiline
              rows={1}
              onChange={pattern => updateRow(index, { pattern })}
            />
            {rewrite ? (
              <TextField
                label="替换内容"
                value={row.replacement}
                multiline
                rows={1}
                onChange={replacement => updateRow(index, { replacement })}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="xs" disabled={index === 0} onClick={() => moveRow(index, index - 1)}>
              上移
            </Button>
            <Button type="button" variant="outline" size="xs" disabled={index === rows.length - 1} onClick={() => moveRow(index, index + 1)}>
              下移
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={() => setDraft(rows.filter((_, position) => position !== index))}>
              移除
            </Button>
            {errors[index] ? <span className="text-xs text-destructive">{errors[index]}</span> : null}
          </div>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => setDraft([...rows, { pattern: '', replacement: '' }])}>
          添加规则
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!changed || errors.some(Boolean)}
          onClick={() => {
            onSave(rewrite ? rows : rows.map(row => row.pattern));
            setDraft(null);
          }}
        >
          保存规则
        </Button>
        {changed ? (
          <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>
            放弃编辑
          </Button>
        ) : null}
      </div>
    </fieldset>
  );
}

export function traceStatusBadgeClass(status: FirewallStageStatus): string {
  if (status === 'pass' || status === 'downstream') return 'status-badge-ok';
  if (status === 'block') return 'status-badge-danger';
  if (status === 'sanitize' || status === 'flag' || status === 'redact') return 'status-badge-warn';
  return '';
}

export function traceStatusLabel(status: FirewallStageStatus, stageId?: FirewallStageId): string {
  if (stageId === 'message_source' && status === 'downstream') return '上游';
  if (stageId === 'memory_ingest' && status === 'pass') return '已摄取';
  if (stageId === 'group_prompt' && status === 'pass') return '已注入';
  if (stageId === 'humanlike' && status === 'pass') return '已接入';
  if (status === 'sanitize' || status === 'redact') {
    if (stageId === 'inbound_rewrite' || stageId === 'outbound_rewrite') return '已重写';
    if (stageId === 'outbound_processing') return '已处理';
  }
  switch (status) {
    case 'pass':
      return '放行';
    case 'block':
      return '拦截';
    case 'sanitize':
      return '净化';
    case 'flag':
      return '标记';
    case 'redact':
      return '脱敏';
    case 'downstream':
      return '下游';
    case 'skipped':
      return '跳过';
    case 'not_reached':
      return '未到达';
  }
}

export function FirewallStageEditor({
  scopeId,
  stageId,
  fw,
  onUpdateField,
}: {
  readonly scopeId?: string;
  readonly stageId: FirewallStageId;
  readonly fw: PlainRecord;
  readonly onUpdateField: (key: string, value: unknown, immediate?: boolean) => void;
}) {
  switch (stageId) {
    case 'admission':
      return (
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <SwitchField
              label="enabled"
              checked={asBool(fw.enabled, true)}
              onChange={v => onUpdateField('enabled', v, true)}
            />
            <SwitchField
              label="inbound_enabled"
              checked={asBool(fw.inbound_enabled, true)}
              onChange={v => onUpdateField('inbound_enabled', v, true)}
            />
            <SwitchField
              label="allow_private"
              checked={asBool(fw.allow_private, true)}
              onChange={v => onUpdateField('allow_private', v, true)}
            />
            <SwitchField
              label="allow_friend_private"
              checked={asBool(fw.allow_friend_private, true)}
              onChange={v => onUpdateField('allow_friend_private', v, true)}
            />
            <SwitchField
              label="allow_group_temp_private"
              checked={asBool(fw.allow_group_temp_private, false)}
              onChange={v => onUpdateField('allow_group_temp_private', v, true)}
            />
            <SwitchField
              label="allow_stranger_private"
              checked={asBool(fw.allow_stranger_private, false)}
              onChange={v => onUpdateField('allow_stranger_private', v, true)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <DirectoryPicker
              mode="group"
              label="allowed_groups"
              values={asArr<number>(fw.allowed_groups)}
              onChange={v => onUpdateField('allowed_groups', v, true)}
            />
            <DirectoryPicker
              mode="group"
              label="blocked_groups"
              values={asArr<number>(fw.blocked_groups)}
              onChange={v => onUpdateField('blocked_groups', v, true)}
            />
            <DirectoryPicker
              mode="group"
              label="private_allowed_groups"
              values={asArr<number>(fw.private_allowed_groups)}
              onChange={v => onUpdateField('private_allowed_groups', v, true)}
            />
            <DirectoryPicker
              mode="user"
              label="private_allowed_users"
              values={asArr<number>(fw.private_allowed_users)}
              onChange={v => onUpdateField('private_allowed_users', v, true)}
            />
            <DirectoryPicker
              mode="user"
              label="private_blocked_users"
              values={asArr<number>(fw.private_blocked_users)}
              onChange={v => onUpdateField('private_blocked_users', v, true)}
            />
          </div>
        </div>
      );

    case 'user_blacklist':
      return (
        <DirectoryPicker
          mode="user"
          label="blocked_users"
          values={asArr<number>(fw.blocked_users)}
          onChange={v => onUpdateField('blocked_users', v, true)}
        />
      );

    case 'inbound_fulltext':
      return (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <SwitchField
              label="builtin_prompt_injection_guard"
              checked={asBool(fw.builtin_prompt_injection_guard, true)}
              onChange={v => onUpdateField('builtin_prompt_injection_guard', v, true)}
            />
            <SelectField
              label="prompt_injection_action"
              value={asStr(fw.prompt_injection_action, 'block') as 'block' | 'sanitize' | 'flag'}
              options={[
                { value: 'block', label: 'block' },
                { value: 'sanitize', label: 'sanitize' },
                { value: 'flag', label: 'flag' },
              ]}
              onChange={v => onUpdateField('prompt_injection_action', v, true)}
            />
            <NumberField
              label="max_inbound_chars"
              value={asNum(fw.max_inbound_chars, 2000)}
              min={100}
              max={20000}
              onChange={v => onUpdateField('max_inbound_chars', v)}
            />
            <SelectField
              label="inbound_oversize_action"
              value={asStr(fw.inbound_oversize_action, 'truncate') as 'truncate' | 'block'}
              options={[
                { value: 'truncate', label: 'truncate' },
                { value: 'block', label: 'block' },
              ]}
              onChange={v => onUpdateField('inbound_oversize_action', v, true)}
            />
          </div>
          <RegexRulesField
            label="inbound_deny_patterns"
            value={fw.inbound_deny_patterns}
            onSave={v => onUpdateField('inbound_deny_patterns', v, true)}
          />
        </div>
      );

    case 'inbound_semantic':
      return (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <SwitchField
              label="semantic_enabled"
              checked={asBool(fw.semantic_enabled, true)}
              onChange={v => onUpdateField('semantic_enabled', v, true)}
            />
            <SwitchField
              label="semantic_text_enabled"
              checked={asBool(fw.semantic_text_enabled, true)}
              onChange={v => onUpdateField('semantic_text_enabled', v, true)}
            />
            <SwitchField
              label="semantic_image_enabled"
              checked={asBool(fw.semantic_image_enabled, true)}
              onChange={v => onUpdateField('semantic_image_enabled', v, true)}
            />
            <SwitchField
              label="block_inbound_images"
              checked={asBool(fw.block_inbound_images, false)}
              onChange={v => onUpdateField('block_inbound_images', v, true)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label="semantic_action"
              value={asStr(fw.semantic_action, 'flag') as 'block' | 'flag' | 'sanitize'}
              options={[
                { value: 'flag', label: 'flag' },
                { value: 'sanitize', label: 'sanitize' },
                { value: 'block', label: 'block' },
              ]}
              onChange={v => onUpdateField('semantic_action', v, true)}
            />
            <NumberField
              label="max_inbound_images"
              value={asNum(fw.max_inbound_images, 12)}
              min={0}
              max={50}
              onChange={v => onUpdateField('max_inbound_images', v)}
            />
          </div>
          <RegexRulesField
            label="semantic_deny_topics"
            value={fw.semantic_deny_topics}
            onSave={v => onUpdateField('semantic_deny_topics', v, true)}
          />
        </div>
      );

    case 'social_media':
      return (
        <div className="space-y-4">
          <SwitchField
            label="启用社交媒体解析"
            checked={asBool(fw.social_media_enabled, true)}
            onChange={value => onUpdateField('social_media_enabled', value, true)}
          />
          <p className="text-sm leading-relaxed text-muted-foreground">
            识别分享卡片和聊天文字中的链接。通过全部入站检查后，按平台设置预取或等待主 Agent 读取。
            已读取的资料会进入对话上下文，开启记忆摄取后还会随原消息归档。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button nativeButton={false} variant="outline" size="sm" render={<Link href="/social-media" />}>
              平台设置与调试
            </Button>
            <Button nativeButton={false} variant="outline" size="sm"
              render={<Link href={`/firewall/memory_ingest?scope=${encodeURIComponent(scopeId ?? 'global')}`} />}>
              09 记忆策略
            </Button>
          </div>
        </div>
      );

    case 'group_context':
      return (
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberField
            label="inbound_dedup_window_ms"
            value={asNum(fw.inbound_dedup_window_ms, 5000)}
            min={0}
            max={120000}
            onChange={v => onUpdateField('inbound_dedup_window_ms', v)}
          />
          <NumberField
            label="inbound_max_per_minute"
            value={asNum(fw.inbound_max_per_minute, 0)}
            min={0}
            max={600}
            onChange={v => onUpdateField('inbound_max_per_minute', v)}
          />
          <SwitchField
            label="validate_reply_content"
            checked={asBool(fw.validate_reply_content, true)}
            onChange={v => onUpdateField('validate_reply_content', v, true)}
          />
        </div>
      );

    case 'protocol_match':
      return (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <NumberField
              label="max_event_skew_sec"
              value={asNum(fw.max_event_skew_sec, 0)}
              min={0}
              max={86400}
              onChange={v => onUpdateField('max_event_skew_sec', v)}
            />
            <NumberField
              label="max_inbound_mentions"
              value={asNum(fw.max_inbound_mentions, 10)}
              min={1}
              max={200}
              onChange={v => onUpdateField('max_inbound_mentions', v)}
            />
            <SwitchField
              label="block_inbound_forward"
              checked={asBool(fw.block_inbound_forward, false)}
              onChange={v => onUpdateField('block_inbound_forward', v, true)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ListField
              label="allowed_time_windows"
              placeholder="08:00-22:00"
              values={asArr<string>(fw.allowed_time_windows)}
              onChange={v => onUpdateField('allowed_time_windows', v, true)}
            />
            <ListField
              label="allowed_inbound_kinds"
              placeholder="message, recall, poke"
              values={asArr<string>(fw.allowed_inbound_kinds)}
              onChange={v => onUpdateField('allowed_inbound_kinds', v, true)}
            />
          </div>
        </div>
      );

    case 'memory_ingest':
      return (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <SwitchField
            label="memory_ingest_enabled"
            checked={asBool(fw.memory_ingest_enabled, true)}
            onChange={v => onUpdateField('memory_ingest_enabled', v, true)}
          />
          <SwitchField
            label="memory_auto_consolidate"
            checked={asBool(fw.memory_auto_consolidate, false)}
            onChange={v => onUpdateField('memory_auto_consolidate', v, true)}
          />
          <SwitchField
            label="memory_recall_enabled"
            checked={asBool(fw.memory_recall_enabled, true)}
            onChange={v => onUpdateField('memory_recall_enabled', v, true)}
          />
          {scopeId && /^[1-9]\d*$/u.test(scopeId) ? (
            <SwitchField
              label="允许成员在私聊召回本群记忆"
              checked={asBool(fw.memory_private_recall_enabled, false)}
              onChange={v => onUpdateField('memory_private_recall_enabled', v, true)}
            />
          ) : null}
          <SwitchField
            label="允许用户请求的定时任务"
            checked={asBool(fw.scheduled_task_agent_enabled, false)}
            onChange={v => onUpdateField('scheduled_task_agent_enabled', v, true)}
          />
        </div>
      );

    case 'group_prompt':
      return (
        <GroupPromptEditor
          scopeId={scopeId}
          enabled={asBool(fw.group_prompt_enabled, true)}
          prompt={asStr(fw.group_prompt, '')}
          onUpdateField={onUpdateField}
        />
      );

    case 'inbound_rewrite':
    case 'outbound_rewrite': {
      const key = stageId === 'inbound_rewrite' ? 'inbound_rewrite_rules' : 'outbound_rewrite_rules';
      return <RegexRulesField key={key} label={key} value={fw[key]} rewrite onSave={v => onUpdateField(key, v, true)} />;
    }

    case 'outbound_fulltext':
      return (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <SwitchField
              label="outbound_enabled"
              checked={asBool(fw.outbound_enabled, true)}
              onChange={v => onUpdateField('outbound_enabled', v, true)}
            />
            <SwitchField
              label="builtin_dlp_guard"
              checked={asBool(fw.builtin_dlp_guard, true)}
              onChange={v => onUpdateField('builtin_dlp_guard', v, true)}
            />
            <SwitchField
              label="allow_outbound_at_all"
              checked={asBool(fw.allow_outbound_at_all, false)}
              onChange={v => onUpdateField('allow_outbound_at_all', v, true)}
            />
            <SwitchField
              label="block_outbound_urls"
              checked={asBool(fw.block_outbound_urls, false)}
              onChange={v => onUpdateField('block_outbound_urls', v, true)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label="dlp_action"
              value={asStr(fw.dlp_action, 'block') as 'block' | 'redact'}
              options={[
                { value: 'block', label: 'block' },
                { value: 'redact', label: 'redact' },
              ]}
              onChange={v => onUpdateField('dlp_action', v, true)}
            />
            <ListField
              label="allowed_outbound_actions"
              values={asArr<string>(fw.allowed_outbound_actions)}
              onChange={v => onUpdateField('allowed_outbound_actions', v, true)}
            />
          </div>
          <RegexRulesField
            label="outbound_deny_patterns"
            value={fw.outbound_deny_patterns}
            onSave={v => onUpdateField('outbound_deny_patterns', v, true)}
          />
        </div>
      );

    case 'outbound_semantic':
      return (
        <div className="space-y-4">
          <SwitchField
            label="outbound_semantic_enabled"
            checked={asBool(fw.outbound_semantic_enabled, true)}
            onChange={v => onUpdateField('outbound_semantic_enabled', v, true)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label="outbound_semantic_action"
              value={asStr(fw.outbound_semantic_action, 'block') as 'block' | 'redact'}
              options={[
                { value: 'block', label: 'block' },
                { value: 'redact', label: 'redact' },
              ]}
              onChange={v => onUpdateField('outbound_semantic_action', v, true)}
            />
            <NumberField
              label="outbound_context_window_size"
              value={asNum(fw.outbound_context_window_size, 4)}
              min={1}
              max={20}
              onChange={v => onUpdateField('outbound_context_window_size', v)}
            />
          </div>
          <RegexRulesField
            label="outbound_semantic_deny_topics"
            value={fw.outbound_semantic_deny_topics}
            onSave={v => onUpdateField('outbound_semantic_deny_topics', v, true)}
          />
        </div>
      );

    case 'outbound_processing':
      return (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <SwitchField
              label="outbound_trim_whitespace"
              checked={asBool(fw.outbound_trim_whitespace)}
              onChange={v => onUpdateField('outbound_trim_whitespace', v, true)}
            />
            <SwitchField
              label="outbound_drop_empty"
              checked={asBool(fw.outbound_drop_empty)}
              onChange={v => onUpdateField('outbound_drop_empty', v, true)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <NumberField
              label="max_outbound_per_minute"
              value={asNum(fw.max_outbound_per_minute, 12)}
              min={1}
              max={300}
              onChange={v => onUpdateField('max_outbound_per_minute', v)}
            />
            <NumberField
              label="outbound_dedup_window_ms"
              value={asNum(fw.outbound_dedup_window_ms, 10000)}
              min={0}
              max={300000}
              onChange={v => onUpdateField('outbound_dedup_window_ms', v)}
            />
            <NumberField
              label="max_outbound_chars"
              value={asNum(fw.max_outbound_chars, 4000)}
              min={200}
              max={20000}
              onChange={v => onUpdateField('max_outbound_chars', v)}
            />
          </div>
          <ListField
            label="outbound_allowed_time_windows"
            placeholder="08:00-22:00"
            values={asArr<string>(fw.outbound_allowed_time_windows)}
            onChange={v => onUpdateField('outbound_allowed_time_windows', v, true)}
          />
        </div>
      );

    default:
      return null;
  }
}
