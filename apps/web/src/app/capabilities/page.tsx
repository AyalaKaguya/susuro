'use client';

import { useCallback, useState } from 'react';
import type { OverviewResponse } from '@susuro/contracts';
import { AcpSkills } from '@/components/AcpSkills';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ListField, NumberField, SelectField, SwitchField, TextField } from '@/components/ConfigFields';
import { AcpModelSettings } from '@/components/models/AcpModelSettings';
import { WakeWordSettings } from '@/components/WakeWordSettings';
import { apiFetch } from '@/lib/api';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import {
  asArr,
  asBool,
  asNum,
  asObj,
  asStr,
  useConfigEditor,
} from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

export default function CapabilitiesPage() {
  const [overview] = useCachedApiState<OverviewResponse>('/api/overview');
  const [error, setError] = useState<string | null>(null);
  const {
    draft,
    syncState,
    errorMsg: configError,
    updateField,
    updateFields,
  } = useConfigEditor();

  const loadOverview = useCallback(async () => {
    try {
      await apiFetch<OverviewResponse>('/api/overview', { reuseRecent: true });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useLiveSync(loadOverview, { eventTypes: ['config', 'runtime'], intervalMs: 15_000 });

  const acp = asObj(draft?.acp);
  const bridge = asObj(draft?.bridge);
  const awareness = asObj(draft?.awareness);
  const acpSummary = overview?.summary.acp;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {acpSummary ? (
            <>
              <Badge variant="outline">{acpSummary.preset}</Badge>
              <Badge variant="secondary" className="tabular-nums">
                工具 {acpSummary.allowedTools.length}
              </Badge>
            </>
          ) : null}
        </div>
        <Badge
          className={
            syncState === 'synced'
              ? 'status-badge-ok'
              : syncState === 'error'
                ? 'status-badge-danger'
                : 'status-badge-warn'
          }
        >
          {syncState === 'synced' ? '已同步' : syncState === 'error' ? '校验失败' : '同步中'}
        </Badge>
      </div>

      {error || configError ? (
        <Alert variant="destructive">
          <AlertDescription>{error || configError}</AlertDescription>
        </Alert>
      ) : null}

      {draft ? (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>ACP 引擎</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <SelectField
                label="preset"
                value={asStr(acp.preset, 'codex') as 'codex' | 'custom'}
                options={[
                  { value: 'codex', label: 'codex' },
                  { value: 'custom', label: 'custom' },
                ]}
                onChange={v => updateField(['acp', 'preset'], v, true)}
              />
              <SelectField
                label="sandbox_mode"
                value={asStr(acp.sandbox_mode, 'read-only') as 'read-only' | 'workspace-write'}
                options={[
                  { value: 'read-only', label: 'read-only' },
                  { value: 'workspace-write', label: 'workspace-write' },
                ]}
                onChange={v => updateField(['acp', 'sandbox_mode'], v, true)}
              />
              <TextField
                label="initial_mode"
                value={asStr(acp.initial_mode, 'read-only')}
                onChange={v => updateField(['acp', 'initial_mode'], v.trim() || 'read-only')}
              />
              <NumberField
                label="request_timeout_ms"
                value={asNum(acp.request_timeout_ms, 120000)}
                min={5000}
                max={1800000}
                onChange={v => updateField(['acp', 'request_timeout_ms'], v)}
              />
              <ListField
                label="allowed_tools"
                values={asArr<string>(acp.allowed_tools)}
                placeholder="read, search, fetch, view_image, web_search, subagent"
                onChange={v => updateField(['acp', 'allowed_tools'], v)}
              />
              <ListField
                label="allowed_mcp_servers"
                values={asArr<string>(acp.allowed_mcp_servers)}
                placeholder="server-a"
                onChange={v => updateField(['acp', 'allowed_mcp_servers'], v)}
              />
              {acp.preset === 'custom' ? (
                <TextField
                  label="command"
                  value={asStr(acp.command)}
                  onChange={v => updateField(['acp', 'command'], v.trim() || undefined)}
                />
              ) : null}
            </CardContent>
          </Card>

          <AcpModelSettings customAgent={acp.preset === 'custom' || Boolean(acp.command)} />
          <AcpSkills />
          <WakeWordSettings awareness={awareness} path={['awareness']} updateFields={updateFields} />

          <Card>
            <CardHeader>
              <CardTitle>桥接与会话</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <NumberField
                  label="context_max_messages"
                  value={asNum(bridge.context_max_messages, 20)}
                  min={1}
                  max={200}
                  onChange={v => updateField(['bridge', 'context_max_messages'], v)}
                />
                <NumberField
                  label="context_max_chars"
                  value={asNum(bridge.context_max_chars, 6000)}
                  min={500}
                  max={100000}
                  onChange={v => updateField(['bridge', 'context_max_chars'], v)}
                />
                <NumberField
                  label="session_idle_ms"
                  value={asNum(bridge.session_idle_ms, 1800000)}
                  min={30000}
                  max={86400000}
                  onChange={v => updateField(['bridge', 'session_idle_ms'], v)}
                />
                <NumberField
                  label="session_max_turns"
                  value={asNum(bridge.session_max_turns, 40)}
                  min={1}
                  max={1000}
                  onChange={v => updateField(['bridge', 'session_max_turns'], v)}
                />
                <NumberField
                  label="async_threshold_ms"
                  value={asNum(bridge.async_threshold_ms, 3000)}
                  min={50}
                  max={60000}
                  onChange={v => updateField(['bridge', 'async_threshold_ms'], v)}
                />
                <SelectField
                  label="async_mode"
                  value={asStr(bridge.async_mode, 'tool') as 'tool' | 'turn'}
                  options={[
                    { value: 'tool', label: 'tool' },
                    { value: 'turn', label: 'turn' },
                  ]}
                  onChange={v => updateField(['bridge', 'async_mode'], v, true)}
                />
                <NumberField
                  label="async_max_ms"
                  value={asNum(bridge.async_max_ms, 300000)}
                  min={1000}
                  max={3600000}
                  onChange={v => updateField(['bridge', 'async_max_ms'], v)}
                />
                <NumberField
                  label="reply_max_chars"
                  value={asNum(bridge.reply_max_chars, 1500)}
                  min={200}
                  max={4000}
                  onChange={v => updateField(['bridge', 'reply_max_chars'], v)}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <SwitchField
                  label="async_notice"
                  checked={asBool(bridge.async_notice, true)}
                  onChange={v => updateField(['bridge', 'async_notice'], v, true)}
                />
                <SwitchField
                  label="private_high_priv_only"
                  checked={asBool(bridge.private_high_priv_only, false)}
                  onChange={v => updateField(['bridge', 'private_high_priv_only'], v, true)}
                />
                <SwitchField
                  label="group_reply_triggers"
                  checked={asBool(bridge.group_reply_triggers, true)}
                  onChange={v => updateField(['bridge', 'group_reply_triggers'], v, true)}
                />
              </div>

              <TextField
                label="system_prompt"
                multiline
                rows={4}
                value={asStr(bridge.system_prompt)}
                onChange={v => updateField(['bridge', 'system_prompt'], v.trim() || undefined)}
              />
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
