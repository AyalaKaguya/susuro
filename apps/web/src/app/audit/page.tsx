'use client';

import { useCallback, useId, useState } from 'react';
import type { AuditResponse, AuditRow } from '@susuro/contracts';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SwitchField, TextField } from '@/components/ConfigFields';
import { DataTable } from '@/components/DataTable';
import { JsonDialog } from '@/components/JsonDialog';
import { apiFetch } from '@/lib/api';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { asBool, asObj, asStr, useConfigEditor } from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

const AUDIT_KIND_OPTIONS = [
  'firewall_inbound',
  'firewall_outbound',
  'tool_permission',
  'workspace_read',
  'workspace_write',
  'admin_action',
  'trigger',
  'rate_limit',
  'sandbox_exec',
] as const;

export default function AuditPage() {
  const [tab, setTab] = useState('records');
  const [date, setDate] = useState('');
  const [kind, setKind] = useState('');
  const [inspectItem, setInspectItem] = useState<AuditRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const qs = new URLSearchParams();
  if (date) qs.set('date', date);
  if (kind) qs.set('kind', kind);
  const path = qs.size ? `/api/audit?${qs}` : '/api/audit';
  const [data] = useCachedApiState<AuditResponse>(path);
  const [latestData] = useCachedApiState<AuditResponse>('/api/audit');
  const baseId = useId();

  const {
    draft,
    syncState,
    errorMsg: configError,
    updateField,
  } = useConfigEditor({ enabled: tab === 'config' });

  const load = useCallback(async () => {
    try {
      await apiFetch<AuditResponse>(path);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [path]);

  useLiveSync(load, {
    enabled: tab === 'records',
    key: path,
    eventTypes: ['inbound', 'outbound', 'config', 'runtime'],
    intervalMs: 30_000,
  });

  const permissions = asObj(draft?.permissions);
  const dateItems = [
    { label: `最新 (${latestData?.selectedDate ?? '-'})`, value: '__latest__' },
    ...Array.from(new Set([...(data?.availableDates ?? latestData?.availableDates ?? []), ...(date ? [date] : [])]))
      .map(d => ({ label: d, value: d })),
  ];
  const kindItems = [
    { label: '全部', value: '__all__' },
    ...AUDIT_KIND_OPTIONS.map(opt => ({ label: opt, value: opt })),
  ];

  return (
    <Tabs
      value={tab}
      onValueChange={setTab}
      className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="records">审计记录</TabsTrigger>
          <TabsTrigger value="config">审计配置</TabsTrigger>
        </TabsList>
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
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{error || configError}</AlertDescription>
        </Alert>
      ) : null}

      <TabsContent value="records" className="mt-0 flex min-h-0 flex-1 flex-col">
        <Card className="flex min-h-0 flex-1 flex-col">
          <CardHeader className="shrink-0">
            <CardTitle>审计记录</CardTitle>
          </CardHeader>
          <CardContent className="flex min-h-0 flex-1 flex-col gap-4">
            <div className="grid shrink-0 gap-3 sm:grid-cols-2 lg:max-w-xl">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${baseId}-date`}>日期</Label>
                <Select
                  items={dateItems}
                  value={date || '__latest__'}
                  onValueChange={v => {
                    if (v !== null) setDate(v === '__latest__' ? '' : v);
                  }}
                >
                  <SelectTrigger id={`${baseId}-date`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {dateItems.map(item => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${baseId}-kind`}>分类</Label>
                <Select
                  items={kindItems}
                  value={kind || '__all__'}
                  onValueChange={v => {
                    if (v !== null) setKind(v === '__all__' ? '' : v);
                  }}
                >
                  <SelectTrigger id={`${baseId}-kind`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {kindItems.map(item => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <DataTable
              fillHeight
              caption="审计记录"
              rowKey={(row, idx) => `${row.ts}-${row.kind}-${row.scopeId}-${row.action}-${idx}`}
              rows={data?.events ?? []}
              emptyText="暂无记录"
              columns={[
                { key: 'ts', label: '时间', render: row => row.ts.slice(11, 19) },
                {
                  key: 'kind',
                  label: '分类',
                  render: row => <Badge variant="secondary">{row.kind}</Badge>,
                },
                { key: 'scopeId', label: '会话', render: row => row.scopeId },
                { key: 'action', label: '动作', render: row => row.action },
                {
                  key: 'allowed',
                  label: '裁决',
                  render: row => (
                    <Badge className={row.allowed ? 'status-badge-ok' : 'status-badge-danger'}>
                      {row.allowed ? '放行' : '拦截'}
                    </Badge>
                  ),
                },
                { key: 'reason', label: '原因', render: row => row.reason },
                {
                  key: 'detail',
                  label: '详情',
                  render: row => (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setInspectItem(row)}
                    >
                      JSON
                    </Button>
                  ),
                },
              ]}
            />
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="config" className="mt-0 flex flex-col gap-4">
        {draft ? (
          <Card>
            <CardHeader>
              <CardTitle>审计配置</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2 lg:max-w-xl">
              <SwitchField
                label="audit_enabled"
                checked={asBool(permissions.audit_enabled, true)}
                onChange={v => updateField(['permissions', 'audit_enabled'], v, true)}
              />
              <TextField
                label="audit_dir"
                value={asStr(permissions.audit_dir, '.run/audit')}
                onChange={v => updateField(['permissions', 'audit_dir'], v.trim() || '.run/audit')}
              />
            </CardContent>
          </Card>
        ) : null}
      </TabsContent>

      <JsonDialog
        open={Boolean(inspectItem)}
        title="审计详情"
        payload={inspectItem}
        onClose={() => setInspectItem(null)}
      />
    </Tabs>
  );
}
