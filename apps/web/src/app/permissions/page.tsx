'use client';

import { useCallback, useId, useState } from 'react';
import type { PermissionsOverview, RolePolicyRow } from '@susuro/contracts';
import { Plus, Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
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
import { ListField, NumberField, SelectField, SwitchField, TextField } from '@/components/ConfigFields';
import { DataTable } from '@/components/DataTable';
import { apiFetch } from '@/lib/api';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import {
  ROLE_NAMES,
  SANDBOX_LEVEL_OPTS,
  asArr,
  asBool,
  asNum,
  asObj,
  asStr,
  useConfigEditor,
} from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

const QQ_ROLE_ITEMS = [
  { label: 'owner', value: 'owner' },
  { label: 'admin', value: 'admin' },
  { label: 'member', value: 'member' },
];

const TRIGGER_MODE_ITEMS = [
  { label: 'explicit', value: 'explicit' },
  { label: '名字唤醒', value: 'name_mention' },
  { label: 'follow_up', value: 'follow_up' },
  { label: 'ambient', value: 'ambient' },
];

const TOOL_KIND_ITEMS = [
  { label: 'read', value: 'read' },
  { label: 'search', value: 'search' },
  { label: 'view_image', value: 'view_image' },
  { label: 'edit', value: 'edit' },
  { label: 'execute', value: 'execute' },
  { label: 'fetch', value: 'fetch' },
  { label: 'web_search', value: 'web_search' },
  { label: 'subagent', value: 'subagent' },
];

export default function PermissionsPage() {
  const [overview] = useCachedApiState<PermissionsOverview>('/api/permissions');
  const [tab, setTab] = useState('matrix');
  const [scopeId, setScopeId] = useState('');
  const [userId, setUserId] = useState('20001');
  const [qqRole, setQqRole] = useState<'owner' | 'admin' | 'member'>('member');
  const [triggerMode, setTriggerMode] = useState<'explicit' | 'name_mention' | 'follow_up' | 'ambient'>('explicit');
  const [toolKind, setToolKind] = useState<
    'read' | 'search' | 'view_image' | 'edit' | 'execute' | 'fetch' | 'web_search' | 'subagent'
  >('read');
  const [checkResult, setCheckResult] = useState<unknown>(null);
  const [newUserId, setNewUserId] = useState('');
  const [newUserRole, setNewUserRole] = useState<(typeof ROLE_NAMES)[number]>('trusted');
  const [error, setError] = useState<string | null>(null);
  const baseId = useId();

  const {
    draft,
    syncState,
    errorMsg: configError,
    updateField,
  } = useConfigEditor({ enabled: tab === 'config' });

  const load = useCallback(async () => {
    try {
      await apiFetch<PermissionsOverview>('/api/permissions');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useLiveSync(load, { enabled: tab === 'matrix', eventTypes: ['config'] });

  const roleRows: RolePolicyRow[] = overview
    ? Object.entries(overview.roles).map(([role, policy]) => ({ role, ...policy }))
    : [];

  const runCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/permissions/check', {
        method: 'POST',
        body: JSON.stringify({
          scopeId: scopeId.trim() || undefined,
          userId: Number(userId),
          qqRole,
          triggerMode,
          toolKind,
        }),
      });
      setCheckResult(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const permissions = asObj(draft?.permissions);
  const rateLimit = asObj(permissions.rate_limit);
  const roles = asObj(permissions.roles);
  const userRoles = asObj(permissions.user_roles);

  return (
    <Tabs value={tab} onValueChange={setTab} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="matrix">角色与仿真</TabsTrigger>
          <TabsTrigger value="config">权限配置</TabsTrigger>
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
        <Alert variant="destructive">
          <AlertDescription>{error || configError}</AlertDescription>
        </Alert>
      ) : null}

      <TabsContent value="matrix" className="mt-0 flex flex-col gap-4">
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle>角色矩阵</CardTitle>
            {overview ? (
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{overview.rateLimit.userPerMinute}/min 用户</Badge>
                <Badge variant="outline">{overview.rateLimit.groupPerMinute}/min 群</Badge>
              </div>
            ) : null}
          </CardHeader>
          <CardContent>
            <DataTable
              caption="角色矩阵"
              rowKey={r => r.role}
              rows={roleRows}
              columns={[
                {
                  key: 'role',
                  label: '角色',
                  render: r => <Badge variant="secondary">{r.role}</Badge>,
                },
                { key: 'trigger', label: '触发', render: r => (r.canTrigger ? '是' : '否') },
                {
                  key: 'proactive',
                  label: '主动介入',
                  render: r => (r.canProactiveTarget ? '是' : '否'),
                },
                { key: 'sandbox', label: '沙箱', render: r => r.sandboxLevel },
                {
                  key: 'tools',
                  label: '工具',
                  render: r => (r.allowedTools.length ? r.allowedTools.join(', ') : '-'),
                },
                {
                  key: 'mcp',
                  label: 'MCP',
                  render: r => (r.allowedMcpServers.length ? r.allowedMcpServers.join(', ') : '-'),
                },
              ]}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>权限仿真</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <form onSubmit={runCheck} className="flex flex-col gap-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-scope`}>会话</Label>
                  <Input
                    id={`${baseId}-scope`}
                    value={scopeId}
                    placeholder="默认群组"
                    onChange={e => setScopeId(e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-user`}>QQ</Label>
                  <Input
                    id={`${baseId}-user`}
                    value={userId}
                    onChange={e => setUserId(e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-qqrole`}>群角色</Label>
                  <Select
                    items={QQ_ROLE_ITEMS}
                    value={qqRole}
                    onValueChange={v => {
                      if (v) setQqRole(v as typeof qqRole);
                    }}
                  >
                    <SelectTrigger id={`${baseId}-qqrole`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {QQ_ROLE_ITEMS.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-mode`}>触发模式</Label>
                  <Select
                    items={TRIGGER_MODE_ITEMS}
                    value={triggerMode}
                    onValueChange={v => {
                      if (v) setTriggerMode(v as typeof triggerMode);
                    }}
                  >
                    <SelectTrigger id={`${baseId}-mode`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {TRIGGER_MODE_ITEMS.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-tool`}>工具</Label>
                  <Select
                    items={TOOL_KIND_ITEMS}
                    value={toolKind}
                    onValueChange={v => {
                      if (v) setToolKind(v as typeof toolKind);
                    }}
                  >
                    <SelectTrigger id={`${baseId}-tool`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {TOOL_KIND_ITEMS.map(item => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div>
                <Button type="submit">检测</Button>
              </div>
            </form>

            {checkResult ? (
              <pre className="code-block">{JSON.stringify(checkResult, null, 2)}</pre>
            ) : null}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="config" className="mt-0 flex flex-col gap-4">
        {draft ? (
          <div className="flex flex-col gap-4">
            <Card>
              <CardHeader>
                <CardTitle>全局限流</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-4 sm:grid-cols-3">
                <SwitchField
                  label="superadmin_exempt"
                  checked={asBool(rateLimit.superadmin_exempt, true)}
                  onChange={v => updateField(['permissions', 'rate_limit', 'superadmin_exempt'], v, true)}
                />
                <NumberField
                  label="user_per_minute"
                  value={asNum(rateLimit.user_per_minute, 8)}
                  min={1}
                  max={1000}
                  onChange={v => updateField(['permissions', 'rate_limit', 'user_per_minute'], v)}
                />
                <NumberField
                  label="group_per_minute"
                  value={asNum(rateLimit.group_per_minute, 24)}
                  min={1}
                  max={5000}
                  onChange={v => updateField(['permissions', 'rate_limit', 'group_per_minute'], v)}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>用户角色覆盖</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="w-44">
                    <TextField
                      label="QQ"
                      value={newUserId}
                      placeholder="QQ"
                      onChange={setNewUserId}
                    />
                  </div>
                  <div className="w-44">
                    <SelectField
                      label="角色"
                      value={newUserRole}
                      options={ROLE_NAMES.map(r => ({ value: r, label: r }))}
                      onChange={setNewUserRole}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      const clean = newUserId.trim();
                      if (!/^[1-9]\d*$/u.test(clean)) return;
                      updateField(['permissions', 'user_roles', clean], newUserRole, true);
                      setNewUserId('');
                    }}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    添加
                  </Button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {Object.entries(userRoles).map(([uid, role]) => (
                    <Badge key={uid} variant="secondary" className="gap-1.5 px-2.5 py-1">
                      <span>
                        {uid}: {String(role)}
                      </span>
                      <button
                        type="button"
                        aria-label={`移除 ${uid}`}
                        className="text-muted-foreground hover:text-destructive"
                        onClick={() => updateField(['permissions', 'user_roles', uid], undefined, true)}
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                      </button>
                    </Badge>
                  ))}
                </div>
              </CardContent>
            </Card>

            <div className="grid gap-4 lg:grid-cols-2">
              {ROLE_NAMES.map(role => {
                const policy = asObj(roles[role]);
                return (
                  <Card key={role}>
                    <CardHeader>
                      <CardTitle>{role}</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <SwitchField
                          label="can_trigger"
                          checked={asBool(policy.can_trigger, role !== 'blocked')}
                          onChange={v =>
                            updateField(['permissions', 'roles', role, 'can_trigger'], v, true)
                          }
                        />
                        <SwitchField
                          label="can_proactive_target"
                          checked={asBool(policy.can_proactive_target, role !== 'blocked')}
                          onChange={v =>
                            updateField(['permissions', 'roles', role, 'can_proactive_target'], v, true)
                          }
                        />
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <SelectField
                          label="sandbox_level"
                          value={
                            asStr(policy.sandbox_level, 'none') as (typeof SANDBOX_LEVEL_OPTS)[number]['value']
                          }
                          options={SANDBOX_LEVEL_OPTS}
                          onChange={v =>
                            updateField(['permissions', 'roles', role, 'sandbox_level'], v, true)
                          }
                        />
                        <NumberField
                          label="max_requests_per_min"
                          allowEmpty
                          value={asNum(policy.max_requests_per_min)}
                          min={0}
                          max={1000}
                          onChange={v =>
                            updateField(['permissions', 'roles', role, 'max_requests_per_min'], v)
                          }
                        />
                      </div>
                      <ListField
                        label="allowed_tools"
                        values={asArr<string>(policy.allowed_tools)}
                        placeholder="web_search, subagent"
                        onChange={v => updateField(['permissions', 'roles', role, 'allowed_tools'], v)}
                      />
                      <ListField
                        label="allowed_mcp_servers"
                        values={asArr<string>(policy.allowed_mcp_servers)}
                        onChange={v =>
                          updateField(['permissions', 'roles', role, 'allowed_mcp_servers'], v)
                        }
                      />
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </div>
        ) : null}
      </TabsContent>
    </Tabs>
  );
}
