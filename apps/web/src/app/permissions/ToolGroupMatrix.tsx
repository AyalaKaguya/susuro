'use client';

import { Fragment, useState } from 'react';
import type { PermissionRole, PermissionsOverview, PermissionToolChange } from '@susuro/contracts';
import { ChevronRight, LockKeyhole, Search } from 'lucide-react';
import { SelectField } from '@/components/ConfigFields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { apiFetch } from '@/lib/api';
import { ROLE_NAMES } from '@/lib/use-config-editor';

const names: Record<PermissionRole, string> = { admin: '管理员', member: '普通成员', stranger: '陌生人' };

export function ToolGroupMatrix({ overview, onSave }: {
  overview: PermissionsOverview;
  onSave: (next: PermissionsOverview) => void;
}) {
  const [scopeId, setScopeId] = useState('global');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [pending, setPending] = useState<PermissionToolChange | null>(null);
  const [error, setError] = useState('');
  const scope = overview.scopes.find(s => s.id === scopeId) ?? overview.scopes[0]!;
  const isGlobal = scope.id === 'global';
  const groups = overview.toolGroups.filter(g => !(scope.id === 'private' && g.groupOnly));
  const overridden = (role: PermissionRole, id: string) => scope.roles[role].overrides[id] !== undefined;
  const visible = groups.filter(g => {
    const native = g.id.startsWith('codex_');
    if (filter === 'native' && !native || filter === 'chat' && native) return false;
    if (filter === 'override' && !ROLE_NAMES.some(role => overridden(role, g.id))) return false;
    return [g.section, g.label, g.id, ...g.tools].join(' ').toLowerCase().includes(query.trim().toLowerCase());
  });
  const sections = [...new Set(visible.map(g => g.section))];
  const update = async (role: PermissionRole, group: string, value: boolean | null) => {
    if (pending) return;
    const change = { role, group, scope: scope.id, value };
    setPending(change);
    setError('');
    try {
      onSave(await apiFetch<PermissionsOverview>('/api/permissions/tool-groups', {
        method: 'PUT', body: JSON.stringify(change),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : '权限保存失败，请重试');
    } finally {
      setPending(null);
    }
  };
  const restoreLabel = isGlobal ? '恢复默认' : '恢复继承';
  return (
    <Card className="min-w-0">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>功能簇授权</CardTitle>
          <Badge variant="outline" role="status" aria-live="polite">
            {pending ? '正在保存' : error ? '保存失败' : '更改自动保存'}
          </Badge>
        </div>
        <CardDescription>
          {isGlobal ? '全局设置适用于所有群聊和私聊。单独设置的会话优先生效。'
            : '未单独设置的权限沿用全局。点开关下的「恢复继承」可取消本会话的覆盖。'}
          展开功能名查看工具和使用条件。授权后仍需满足防火墙、沙箱及服务开关要求。
        </CardDescription>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-4">
        <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_0.8fr_1.2fr]">
          <SelectField label="作用域" value={scope.id}
            options={overview.scopes.map(s => ({ value: s.id, label: s.label }))} onChange={setScopeId} />
          <SelectField label="显示范围" value={filter} options={[
            { value: 'all', label: '全部功能' }, { value: 'chat', label: '苏苏洛工具' },
            { value: 'native', label: 'Codex 原生' }, { value: 'override', label: '仅单独设置' },
          ]} onChange={setFilter} />
          <div className="relative sm:col-span-2 lg:col-span-1">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input type="search" aria-label="搜索功能或工具" placeholder="搜索功能或工具名" className="pl-9"
              value={query} onChange={e => setQuery(e.target.value)} />
          </div>
        </div>
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <div className="max-h-[68dvh] overflow-auto rounded-lg border">
          <table className="w-full table-fixed text-left text-sm">
            <thead className="sticky top-0 z-10 bg-card text-xs shadow-[0_1px_0_var(--border)]">
              <tr>
                <th className="px-2 py-3 font-medium sm:px-4">功能 <span className="font-normal text-muted-foreground">{visible.length} / {groups.length}</span></th>
                {ROLE_NAMES.map(role => (
                  <th key={role} className="w-[21%] px-0.5 py-3 text-center font-medium sm:w-[16%]">
                    {names[role]}
                    <span className="mt-1 block text-[11px] font-normal text-muted-foreground">
                      {scope.roles[role].canTrigger ? '已开 ' + groups.filter(g => scope.roles[role].grants[g.id]).length : '禁触发'}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sections.map(section => (
                <Fragment key={section}>
                  <tr className="bg-muted/70 text-xs text-muted-foreground">
                    <th colSpan={4} scope="colgroup" className="px-2 py-2 font-medium sm:px-4">{section}</th>
                  </tr>
                  {visible.filter(g => g.section === section).map(g => (
                    <tr key={g.id} className="border-b last:border-0 hover:bg-muted/25">
                      <td className="px-2 py-3 align-middle sm:px-4">
                        <details className="group">
                          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium sm:text-sm">
                            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-open:rotate-90" aria-hidden="true" />
                            {g.label}
                            <span className="hidden text-xs font-normal text-muted-foreground sm:inline">{g.tools.length} 项</span>
                          </summary>
                          <div className="mt-2 grid gap-2 text-xs leading-relaxed text-muted-foreground sm:pl-5">
                            <p>{g.note}</p>
                            <div className="flex flex-wrap gap-1">{g.tools.map(tool =>
                              <code className="max-w-full rounded bg-muted px-1.5 py-0.5 text-[11px] [overflow-wrap:anywhere]" key={tool}>{tool}</code>)}</div>
                          </div>
                        </details>
                      </td>
                      {ROLE_NAMES.map(role => {
                        const custom = overridden(role, g.id);
                        const label = names[role] + ' · ' + g.label;
                        const saving = pending?.scope === scope.id && pending.role === role && pending.group === g.id;
                        return (
                          <td key={role} className="px-0.5 py-2 text-center align-middle">
                            {g.adminOnly && role !== 'admin' ? (
                              <span title="仅限管理员" className="inline-flex items-center text-muted-foreground">
                                <LockKeyhole className="size-3.5" aria-label="仅限管理员" />
                              </span>
                            ) : (
                              <div className="flex flex-col items-center gap-1">
                                <Switch aria-label={label} disabled={!!pending}
                                  checked={(saving ? pending.value : null) ?? scope.roles[role].grants[g.id] ?? false}
                                  onCheckedChange={v => void update(role, g.id, v)} />
                                {custom ? (
                                  <button type="button" className="cursor-pointer text-[11px] text-primary underline-offset-2 hover:underline"
                                    disabled={!!pending} aria-label={label + ' · ' + restoreLabel}
                                    onClick={() => void update(role, g.id, null)}>{restoreLabel}</button>
                                ) : <span className="text-[11px] text-muted-foreground">{isGlobal ? '默认' : '继承'}</span>}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </Fragment>
              ))}
              {!visible.length && <tr><td colSpan={4} className="p-6 text-center text-sm text-muted-foreground">
                没有符合条件的功能簇
                <Button type="button" size="sm" variant="link" onClick={() => { setQuery(''); setFilter('all'); }}>清除筛选</Button>
              </td></tr>}
            </tbody>
          </table>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          锁定项仅限管理员。聊天工具每次调用都会检查权限，原生工具在下一轮刷新。关闭权限不会删除已有记忆、聊天历史或文件。
        </p>
      </CardContent>
    </Card>
  );
}
