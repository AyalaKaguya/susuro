'use client';

import { useCallback, useState } from 'react';
import type { SandboxResponse } from '@susuro/contracts';
import { Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { NumberField, SelectField, SwitchField, TextField } from '@/components/ConfigFields';
import { DataTable } from '@/components/DataTable';
import { apiFetch } from '@/lib/api';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import { asBool, asNum, asObj, asStr, useConfigEditor } from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

export default function SandboxesPage() {
  const [data] = useCachedApiState<SandboxResponse>('/api/sandboxes');
  const [tab, setTab] = useState('workspaces');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const {
    draft,
    syncState,
    errorMsg: configError,
    updateField,
  } = useConfigEditor({ enabled: tab === 'config' });

  const load = useCallback(async () => {
    try {
      await apiFetch<SandboxResponse>('/api/sandboxes');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useLiveSync(load, { enabled: tab === 'workspaces', intervalMs: 10_000 });

  const cleanupTmp = async (scopeId: string) => {
    try {
      const res = await apiFetch<{ removed: number }>(
        `/api/sandboxes/${encodeURIComponent(scopeId)}/cleanup-tmp`,
        { method: 'POST' },
      );
      setNotice(`${scopeId} 已清理 ${res.removed} 项`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const sandbox = asObj(draft?.sandbox);

  return (
    <Tabs
      value={tab}
      onValueChange={setTab}
      className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="workspaces">工作区</TabsTrigger>
          <TabsTrigger value="config">沙箱配置</TabsTrigger>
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
      {notice ? (
        <Alert className="status-alert-ok shrink-0">
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      ) : null}

      <TabsContent value="workspaces" className="mt-0 flex min-h-0 flex-1 flex-col">
        {data ? (
          <Card className="flex min-h-0 flex-1 flex-col">
            <CardHeader className="flex shrink-0 flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle>工作区</CardTitle>
              <div className="flex flex-wrap gap-2">
                <Badge variant="secondary">{data.config.executor}</Badge>
                <Badge variant="outline">
                  {Math.round(data.config.maxWorkspaceBytes / 1024 / 1024)} MB / {data.config.maxWorkspaceFiles} 文件
                </Badge>
                <Badge variant="outline">网络 {data.config.networkEnabled ? '开' : '关'}</Badge>
              </div>
            </CardHeader>
            <CardContent className="flex min-h-0 flex-1 flex-col">
              <DataTable
                fillHeight
                caption="工作区列表"
                rowKey={row => row.scopeKey}
                rows={data.items}
                emptyText="暂无工作区"
                columns={[
                  { key: 'scopeId', label: '会话', render: row => row.scopeId },
                  { key: 'bytes', label: '字节', render: row => `${row.totalBytes} B` },
                  {
                    key: 'files',
                    label: '文件',
                    render: row => `${row.fileCount} (tmp: ${row.tmpFileCount})`,
                  },
                  {
                    key: 'quota',
                    label: '配额',
                    render: row => (
                      <Badge className={row.quotaOk ? 'status-badge-ok' : 'status-badge-danger'}>
                        {row.quotaOk ? '正常' : '超限'}
                      </Badge>
                    ),
                  },
                  {
                    key: 'actions',
                    label: '操作',
                    render: row => (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void cleanupTmp(row.scopeId)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        清理 tmp
                      </Button>
                    ),
                  },
                ]}
              />
            </CardContent>
          </Card>
        ) : null}
      </TabsContent>

      <TabsContent value="config" className="mt-0 flex flex-col gap-4">
        {draft ? (
          <Card>
            <CardHeader>
              <CardTitle>沙箱配置</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <SelectField
                label="executor"
                value={
                  asStr(sandbox.executor, 'none') as 'none' | 'codex-sandbox' | 'node-permission' | 'docker'
                }
                options={[
                  { value: 'none', label: 'none' },
                  { value: 'node-permission', label: 'node-permission' },
                  { value: 'codex-sandbox', label: 'codex-sandbox' },
                  { value: 'docker', label: 'docker' },
                ]}
                onChange={v => updateField(['sandbox', 'executor'], v, true)}
              />
              <SwitchField
                label="network_enabled"
                checked={asBool(sandbox.network_enabled, false)}
                onChange={v => updateField(['sandbox', 'network_enabled'], v, true)}
              />
              <TextField
                label="root_dir"
                value={asStr(sandbox.root_dir, '.run/sandboxes')}
                onChange={v => updateField(['sandbox', 'root_dir'], v.trim() || '.run/sandboxes')}
              />
              <NumberField
                label="max_workspace_bytes"
                value={asNum(sandbox.max_workspace_bytes, 67108864)}
                min={1024}
                max={2147483648}
                onChange={v => updateField(['sandbox', 'max_workspace_bytes'], v)}
              />
              <NumberField
                label="max_workspace_files"
                value={asNum(sandbox.max_workspace_files, 200)}
                min={1}
                max={50000}
                onChange={v => updateField(['sandbox', 'max_workspace_files'], v)}
              />
              <NumberField
                label="exec_timeout_ms"
                value={asNum(sandbox.exec_timeout_ms, 10000)}
                min={500}
                max={300000}
                onChange={v => updateField(['sandbox', 'exec_timeout_ms'], v)}
              />
              <NumberField
                label="max_output_bytes"
                value={asNum(sandbox.max_output_bytes, 65536)}
                min={256}
                max={1048576}
                onChange={v => updateField(['sandbox', 'max_output_bytes'], v)}
              />
              <TextField
                label="docker_image"
                value={asStr(sandbox.docker_image, 'node:24-alpine')}
                onChange={v => updateField(['sandbox', 'docker_image'], v.trim() || undefined)}
              />
            </CardContent>
          </Card>
        ) : null}
      </TabsContent>
    </Tabs>
  );
}
