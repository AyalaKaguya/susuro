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
import { useLiveSync } from '@/lib/use-live-sync';

const ROLE_DISPLAY: Record<string, { label: string; hint: string }> = {
  admin: { label: 'admin · 管理员', hint: 'high_priv_qq_set 或显式 admin；群聊隔离注入 + 完整可执行工具' },
  member: { label: 'member · 群友', hint: '受管群成员及群友单聊；群内常驻不切换，具备丰富聊天与工作区读写能力' },
  stranger: { label: 'stranger · 陌生人', hint: '未入受管群的陌生私聊；仅基础纯文对话，无记忆与工作区能力' },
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

function formatCapabilities(caps: RolePolicyRow['chatCapabilities'] | undefined): string[] {
  if (!caps) return [];
  const tags: string[] = [];
  if (caps.richOutbound) tags.push('富媒体/文件/语音');
  if (caps.memoryAccess) tags.push('记忆/归档/画像');
  if (caps.scheduledTasks) tags.push('定时提醒');
  if (caps.adminActions) tags.push('沙箱执行与运维');
  return tags;
}

export default function PermissionsPage() {
  const [overview] = useCachedApiState<PermissionsOverview>('/api/permissions');
  const [tab, setTab] = useState('matrix');
  const [scopeId, setScopeId] = useState('');
  const [userId, setUserId] = useState('20001');
  const [privateSubType, setPrivateSubType] = useState<'auto' | 'friend' | 'group' | 'other'>('auto');
  const [triggerMode, setTriggerMode] = useState<'explicit' | 'name_mention' | 'follow_up' | 'ambient'>('explicit');
  const [toolKind, setToolKind] = useState<
    'read' | 'search' | 'view_image' | 'edit' | 'execute' | 'fetch' | 'web_search' | 'subagent'
  >('read');
  const [mcpServer, setMcpServer] = useState('');
  const [checkResult, setCheckResult] = useState<unknown>(null);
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

  useLiveSync(load, { enabled: tab === 'matrix', eventTypes: ['config'] });

  const roleRows: RolePolicyRow[] = overview
    ? ROLE_NAMES
        .filter(role => Boolean(overview.roles[role]))
        .map(role => ({ role, ...overview.roles[role]! }))
    : [];

  const runCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/permissions/check', {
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
          <TabsTrigger value="matrix">三层矩阵与仿真</TabsTrigger>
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
            <div>
              <CardTitle>三层 RBAC 权限矩阵</CardTitle>
              <CardDescription>
                群内日常聊天锁定为 member 会话，仅在管理员发言时动态隔离注入 admin 可执行能力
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
                  key: 'chatCapabilities',
                  label: 'Chat MCP 能力',
                  render: r => {
                    const tags = formatCapabilities(r.chatCapabilities);
                    return tags.length ? (
                      <div className="flex flex-wrap gap-1">
                        {tags.map(tag => (
                          <Badge key={tag} variant="outline">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      '仅纯文发送'
                    );
                  },
                },
                {
                  key: 'tools',
                  label: 'ACP 工具',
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
              输入群号或 private:QQ号，验证身份识别（陌生人 / 群友 / 管理员）、工具与外部 MCP 判定
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <form aria-labelledby={simTitleId} onSubmit={runCheck} className="flex flex-col gap-4">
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
              <div role="status" aria-live="polite">
                <pre className="code-block">{JSON.stringify(checkResult, null, 2)}</pre>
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
                const chatCaps = asObj(policy.chat_capabilities);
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

                      <fieldset className="space-y-2 rounded-md border p-3">
                        <legend className="px-1 text-xs font-medium text-muted-foreground">
                          Chat MCP 内置能力
                        </legend>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <SwitchField
                            label="富媒体/文件/语音"
                            checked={asBool(chatCaps.rich_outbound, role !== 'stranger')}
                            onChange={v =>
                              updateField(['permissions', 'roles', role, 'chat_capabilities', 'rich_outbound'], v, true)
                            }
                          />
                          <SwitchField
                            label="记忆/画像/归档"
                            checked={asBool(chatCaps.memory_access, role !== 'stranger')}
                            onChange={v =>
                              updateField(['permissions', 'roles', role, 'chat_capabilities', 'memory_access'], v, true)
                            }
                          />
                          <SwitchField
                            label="定时提醒"
                            checked={asBool(chatCaps.scheduled_tasks, role !== 'stranger')}
                            onChange={v =>
                              updateField(['permissions', 'roles', role, 'chat_capabilities', 'scheduled_tasks'], v, true)
                            }
                          />
                          <SwitchField
                            label="管理员可执行工具"
                            checked={asBool(chatCaps.admin_actions, role === 'admin')}
                            onChange={v =>
                              updateField(['permissions', 'roles', role, 'chat_capabilities', 'admin_actions'], v, true)
                            }
                          />
                        </div>
                      </fieldset>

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
                        placeholder="read, search, web_search, edit, execute"
                        onChange={v => updateField(['permissions', 'roles', role, 'allowed_tools'], v)}
                      />
                      <ListField
                        label="allowed_mcp_servers"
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
