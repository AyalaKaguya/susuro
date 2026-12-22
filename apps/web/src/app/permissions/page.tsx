'use client';

import { useCallback, useId, useState } from 'react';
import type { PermissionsOverview, RolePolicyRow } from '@susuro/contracts';
import { Plus, Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { ToolGroupMatrix } from './ToolGroupMatrix';
import { useLiveSync } from '@/lib/use-live-sync';

const ROLE_DISPLAY: Record<string, { label: string; hint: string }> = {
  admin: { label: 'admin · 管理员', hint: '高权限名单或显式指定。原生命令还需本轮授权。' },
  member: { label: 'member · 群友', hint: '受管群成员及群友私聊。以功能簇授权和沙箱等级为准。' },
  stranger: { label: 'stranger · 陌生人', hint: '未确认受管群成员关系的私聊，默认仅开放基础功能。' },
};

const PRIVATE_SUBTYPE_ITEMS = [
  { label: '无（按群聊或目录判断）', value: 'auto' },
  { label: 'friend（好友私聊）', value: 'friend' },
  { label: 'group（群临时会话）', value: 'group' },
  { label: 'other（陌生人临时会话）', value: 'other' },
];

const TRIGGER_MODE_ITEMS = [
  { label: 'explicit（显式/@/私聊）', value: 'explicit' },
  { label: 'name_mention（名字唤醒）', value: 'name_mention' },
  { label: 'follow_up（追问）', value: 'follow_up' },
  { label: 'ambient（主动插话）', value: 'ambient' },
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

interface SimulationResult {
  resolvedPermissions: { role: string; toolGroups: Record<string, boolean> };
  trigger: { allowed: boolean; reason: string };
  tools: { chat: string[]; native?: Record<string, boolean | string[]> };
  toolDecision?: { allowed: boolean };
  mcpDecision?: { allowed: boolean };
}

export default function PermissionsPage() {
  const [overview, setOverview] = useCachedApiState<PermissionsOverview>('/api/permissions');
  const [tab, setTab] = useState('tools');
  const [scopeId, setScopeId] = useState('');
  const [userId, setUserId] = useState('20001');
  const [privateSubType, setPrivateSubType] = useState<'auto' | 'friend' | 'group' | 'other'>('auto');
  const [triggerMode, setTriggerMode] = useState<'explicit' | 'name_mention' | 'follow_up' | 'ambient'>('explicit');
  const [toolKind, setToolKind] = useState<
    'read' | 'search' | 'view_image' | 'edit' | 'execute' | 'fetch' | 'web_search' | 'subagent'
  >('read');
  const [mcpServer, setMcpServer] = useState('');
  const [checkResult, setCheckResult] = useState<SimulationResult | null>(null);
  const [newUserId, setNewUserId] = useState('');
  const [newUserRole, setNewUserRole] = useState<(typeof ROLE_NAMES)[number]>('admin');
  const [error, setError] = useState<string | null>(null);
  const baseId = useId();
  const simTitleId = `${baseId}-sim-title`;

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

  useLiveSync(load, { enabled: tab !== 'config', eventTypes: ['config'] });

  const roleRows: RolePolicyRow[] = overview
    ? ROLE_NAMES
        .filter(role => Boolean(overview.roles[role]))
        .map(role => ({ role, ...overview.roles[role]! }))
    : [];

  const runCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<SimulationResult>('/api/permissions/check', {
        method: 'POST',
        body: JSON.stringify({
          scopeId: scopeId.trim() || undefined,
          userId: Number(userId),
          ...(privateSubType !== 'auto' ? { privateSubType } : {}),
          triggerMode,
          toolKind,
          mcpServer: mcpServer.trim() || undefined,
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
          <TabsTrigger value="tools">功能簇</TabsTrigger>
          <TabsTrigger value="matrix">角色与仿真</TabsTrigger>
          <TabsTrigger value="config">基础配置</TabsTrigger>
        </TabsList>
        {tab === 'config' && <Badge
          className={
            syncState === 'synced'
              ? 'status-badge-ok'
              : syncState === 'error'
                ? 'status-badge-danger'
                : 'status-badge-warn'
          }
        >
          {syncState === 'synced' ? '已同步' : syncState === 'error' ? '校验失败' : '同步中'}
        </Badge>}
      </div>

      {error || configError ? (
        <Alert variant="destructive">
          <AlertDescription>{error || configError}</AlertDescription>
        </Alert>
      ) : null}

      <TabsContent value="tools" className="mt-0 min-w-0">
        {overview?.scopes?.length
          ? <ToolGroupMatrix overview={overview} onSave={value => { setOverview(value); setCheckResult(null); }} />
          : !error && <p role="status" className="p-4 text-muted-foreground">正在读取角色授权…</p>}
      </TabsContent>

      <TabsContent value="matrix" className="mt-0 flex flex-col gap-4">
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>三层 RBAC 权限矩阵</CardTitle>
              <CardDescription>
                下表显示全局角色策略。仿真按实际会话、发送者和当前功能簇授权计算。
              </CardDescription>
            </div>
            {overview ? (
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{overview.rateLimit.userPerMinute}/min 用户</Badge>
                <Badge variant="outline">{overview.rateLimit.groupPerMinute}/min 群</Badge>
                <Badge variant="outline">{overview.rateLimit.adminExempt ? '管理员免限流' : '管理员受限流'}</Badge>
              </div>
            ) : null}
          </CardHeader>
          <CardContent>
            <DataTable
              caption="三层权限矩阵"
              rowKey={r => r.role}
              rows={roleRows}
              columns={[
                {
                  key: 'role',
                  label: '等级',
                  render: r => (
                    <Badge variant={r.role === 'admin' ? 'default' : 'secondary'}>
                      {ROLE_DISPLAY[r.role]?.label ?? r.role}
                    </Badge>
                  ),
                },
                {
                  key: 'trigger',
                  label: '触发 / 主动',
                  render: r => `${r.canTrigger ? '可触发' : '禁触发'} / ${r.canProactiveTarget ? '可主动' : '仅显式'}`,
                },
                { key: 'sandbox', label: '工作区沙箱', render: r => r.sandboxLevel },
                {
                  key: 'toolGroups',
                  label: '已授权功能簇',
                  render: r => {
                    const grants = overview?.scopes?.[0]?.roles[r.role as (typeof ROLE_NAMES)[number]]?.grants;
                    return grants ? Object.values(grants).filter(Boolean).length + ' / ' + overview?.toolGroups.length : '—';
                  },
                },
                {
                  key: 'tools',
                  label: 'ACP 基础列表',
                  render: r => (r.allowedTools.length ? r.allowedTools.join(', ') : '-'),
                },
                {
                  key: 'mcp',
                  label: '外部 MCP',
                  render: r => (r.allowedMcpServers.length ? r.allowedMcpServers.join(', ') : '-'),
                },
              ]}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle id={simTitleId}>权限仿真</CardTitle>
            <CardDescription>
              输入群号或 private:QQ号，查看角色、可见的聊天工具、原生授权和外部 MCP 判定。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <form aria-labelledby={simTitleId} onSubmit={runCheck} onChange={() => setCheckResult(null)} className="flex flex-col gap-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-scope`}>会话（群号或 private:QQ号）</Label>
                  <Input
                    id={`${baseId}-scope`}
                    name="scopeId"
                    value={scopeId}
                    placeholder="留空默认首个受管群"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={e => setScopeId(e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-user`}>发送者 QQ</Label>
                  <Input
                    id={`${baseId}-user`}
                    name="userId"
                    type="text"
                    inputMode="numeric"
                    required
                    value={userId}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={e => setUserId(e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-subtype`}>私聊来源</Label>
                  <Select
                    items={PRIVATE_SUBTYPE_ITEMS}
                    value={privateSubType}
                    onValueChange={v => {
                      if (v) setPrivateSubType(v as typeof privateSubType);
                    }}
                  >
                    <SelectTrigger id={`${baseId}-subtype`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {PRIVATE_SUBTYPE_ITEMS.map(item => (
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
                  <Label htmlFor={`${baseId}-tool`}>ACP 原生工具</Label>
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
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${baseId}-mcp`}>外部 MCP 服务器（可选）</Label>
                  <Input
                    id={`${baseId}-mcp`}
                    name="mcpServer"
                    value={mcpServer}
                    placeholder="如 github / context7"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={e => setMcpServer(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <Button type="submit">执行仿真检测</Button>
              </div>
            </form>

            {checkResult ? (
              <div role="status" aria-live="polite" className="grid min-w-0 gap-3 rounded-lg border p-4">
                <div className="flex flex-wrap gap-2">
                  <Badge>{ROLE_DISPLAY[checkResult.resolvedPermissions.role]?.label}</Badge>
                  <Badge variant={checkResult.trigger.allowed ? 'secondary' : 'destructive'}>
                    {checkResult.trigger.allowed ? '允许触发' : '触发受限 · ' + checkResult.trigger.reason}
                  </Badge>
                  {checkResult.toolDecision && <Badge variant="outline">ACP 检测 · {checkResult.toolDecision.allowed ? '允许' : '拒绝'}</Badge>}
                  {checkResult.mcpDecision && <Badge variant="outline">外部 MCP · {checkResult.mcpDecision.allowed ? '允许' : '拒绝'}</Badge>}
                </div>
                <p className="text-sm font-medium">可见的苏苏洛工具 · {checkResult.tools.chat.length}</p>
                <div className="flex flex-wrap gap-1.5">{checkResult.tools.chat.map(tool => (
                  <code className="rounded bg-muted px-1.5 py-1 text-xs" key={tool}>{tool}</code>
                ))}</div>
                {checkResult.tools.native && <p className="text-xs leading-relaxed text-muted-foreground">
                  Codex 已授权 {Object.entries(checkResult.tools.native).filter(([, v]) => Array.isArray(v) ? v.length : v)
                    .map(([k]) => ({ shell: '命令', images: '看图', web: '网页搜索', agents: '子代理', goals: '线程目标', servers: '外部 MCP' }[k]))
                    .join('、') || '0 项'}
                </p>}
                <details className="min-w-0">
                  <summary className="cursor-pointer text-xs text-muted-foreground">查看各项权限与判定详情</summary>
                  <pre className="code-block">{JSON.stringify(checkResult, null, 2)}</pre>
                </details>
              </div>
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
                  label="admin_exempt（管理员免限流）"
                  checked={asBool(rateLimit.admin_exempt, true)}
                  onChange={v => updateField(['permissions', 'rate_limit', 'admin_exempt'], v, true)}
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
                <CardTitle>用户等级覆盖</CardTitle>
                <CardDescription>
                  未显式覆盖的用户自动按规则解析：high_priv_qq_set → admin，受管群成员及群友单聊 → member，其余私聊 → stranger（拉黑请配置在防火墙）
                </CardDescription>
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
                      label="等级"
                      value={newUserRole}
                      options={ROLE_NAMES.map(r => ({ value: r, label: ROLE_DISPLAY[r]?.label ?? r }))}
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

            <div className="grid gap-4 lg:grid-cols-3">
              {ROLE_NAMES.map(role => {
                const policy = asObj(roles[role]);
                const info = ROLE_DISPLAY[role];
                return (
                  <Card key={role}>
                    <CardHeader>
                      <CardTitle>{info?.label ?? role}</CardTitle>
                      {info?.hint ? <CardDescription>{info.hint}</CardDescription> : null}
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <SwitchField
                          label="can_trigger"
                          checked={asBool(policy.can_trigger, true)}
                          onChange={v =>
                            updateField(['permissions', 'roles', role, 'can_trigger'], v, true)
                          }
                        />
                        <SwitchField
                          label="can_proactive_target"
                          checked={asBool(policy.can_proactive_target, role !== 'stranger')}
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
                        label="ACP 基础授权（allowed_tools）"
                        values={asArr<string>(policy.allowed_tools)}
                        placeholder="read, search, web_search, edit, execute"
                        onChange={v => updateField(['permissions', 'roles', role, 'allowed_tools'], v)}
                      />
                      <ListField
                        label="外部 MCP 白名单"
                        values={asArr<string>(policy.allowed_mcp_servers)}
                        placeholder="* 或具体 MCP 名"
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
