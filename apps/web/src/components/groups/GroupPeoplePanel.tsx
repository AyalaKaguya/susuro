'use client';

import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { GroupMemberItem } from '@susuro/contracts';
import { DataTable } from '@/components/DataTable';
import { MemberPersonaSheet } from '@/components/personas/MemberPersonaSheet';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';

type MemberFilterMode = 'all' | 'active' | 'staff' | 'persona';
const PEOPLE_PAGE_SIZE = 50;

function personaStatusBadge(persona: GroupMemberItem['persona']) {
  if (!persona || (!persona.hasCustomImage && !persona.hasAppearanceNote)) {
    return { label: '默认头像', className: '', variant: 'outline' as const };
  }
  if (persona.imageSource === 'group_override') {
    return { label: '本群覆写', className: 'status-badge-ok', variant: 'default' as const };
  }
  if (persona.imageSource === 'global') {
    return { label: '全局人设', className: 'status-badge-ok', variant: 'default' as const };
  }
  return {
    label: persona.noteSource === 'group_override' ? '本群文字' : '全局文字',
    className: '',
    variant: 'secondary' as const,
  };
}

export function GroupPeoplePanel({
  scopeId,
  members,
  onFilterByMember,
  onPersonaUpdated,
}: {
  readonly scopeId?: string;
  readonly members: readonly GroupMemberItem[];
  readonly onFilterByMember: (userId: number) => void;
  readonly onPersonaUpdated?: () => void;
}) {
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [mode, setMode] = useState<MemberFilterMode>('all');
  const [page, setPage] = useState(1);
  const [editingMember, setEditingMember] = useState<{ userId: number; displayName: string } | null>(null);

  const customPersonaCount = useMemo(
    () => members.filter(m => m.persona?.hasCustomImage || m.persona?.hasAppearanceNote).length,
    [members],
  );

  const filtered = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return members.filter(m => {
      if (mode === 'active' && !m.isActive5m && m.messageCountRecent === 0) return false;
      if (mode === 'staff' && m.role !== 'owner' && m.role !== 'admin' && !m.isBot) return false;
      if (mode === 'persona' && !m.persona?.hasCustomImage && !m.persona?.hasAppearanceNote) return false;
      if (!q) return true;
      return (
        m.displayName.toLowerCase().includes(q) ||
        String(m.userId).includes(q) ||
        m.permissionRole.toLowerCase().includes(q) ||
        (m.lastMessagePreview?.toLowerCase().includes(q) ?? false) ||
        (m.persona?.appearanceNote?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [members, deferredQuery, mode]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PEOPLE_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);

  useEffect(() => {
    setPage(1);
  }, [deferredQuery, mode]);

  const pagedRows = useMemo(() => {
    const start = (currentPage - 1) * PEOPLE_PAGE_SIZE;
    return filtered.slice(start, start + PEOPLE_PAGE_SIZE);
  }, [filtered, currentPage]);

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <search className="min-w-44 flex-1">
          <Input
            type="search"
            aria-label="筛选成员"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索称呼 / QQ / 权限 / 人设"
          />
        </search>

        <ToggleGroup
          multiple={false}
          value={[mode]}
          onValueChange={val => {
            const next = val[0] as MemberFilterMode | undefined;
            if (next) setMode(next);
          }}
          variant="outline"
          className="*:data-[slot=toggle-group-item]:px-2.5! *:data-[slot=toggle-group-item]:text-xs"
        >
          <ToggleGroupItem value="all">全部 ({members.length})</ToggleGroupItem>
          <ToggleGroupItem value="active">活跃</ToggleGroupItem>
          <ToggleGroupItem value="staff">管理</ToggleGroupItem>
          <ToggleGroupItem value="persona">已设人设 ({customPersonaCount})</ToggleGroupItem>
        </ToggleGroup>
      </div>

      <DataTable
        caption="参与成员"
        rowKey={m => String(m.userId)}
        rows={pagedRows}
        emptyText="暂无匹配成员"
        columns={[
          {
            key: 'displayName',
            label: '称呼',
            render: m => (
              <div className="flex items-center gap-1.5">
                <span>{m.displayName}</span>
                {m.isActive5m ? (
                  <Badge className="status-badge-ok px-1.5 py-0 text-[10px]">5m</Badge>
                ) : null}
              </div>
            ),
          },
          { key: 'userId', label: 'QQ', render: m => <span className="tabular-nums">{m.userId}</span> },
          {
            key: 'role',
            label: '群角色',
            render: m => <Badge variant="secondary">{m.role}</Badge>,
          },
          {
            key: 'permissionRole',
            label: '权限',
            render: m => <Badge variant="outline">{m.permissionRole}</Badge>,
          },
          {
            key: 'persona',
            label: '人设 Alt',
            render: m => {
              const status = personaStatusBadge(m.persona);
              return (
                <div className="flex max-w-[200px] items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-auto px-1.5 py-0.5"
                    aria-label={`${status.label}：管理 ${m.displayName} 的人设`}
                    onClick={() => setEditingMember({ userId: m.userId, displayName: m.displayName })}
                  >
                    <Badge variant={status.variant} className={`${status.className} text-[10px]`}>
                      {status.label}
                    </Badge>
                  </Button>
                  {m.persona?.appearanceNote ? (
                    <span className="truncate text-[11px] text-muted-foreground">
                      {m.persona.appearanceNote}
                    </span>
                  ) : null}
                </div>
              );
            },
          },
          {
            key: 'count',
            label: '发言',
            render: m =>
              m.messageCountRecent > 0 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="tabular-nums"
                  onClick={() => onFilterByMember(m.userId)}
                >
                  {m.messageCountRecent}
                </Button>
              ) : (
                <span className="text-muted-foreground tabular-nums">0</span>
              ),
          },
          {
            key: 'active',
            label: '最后活跃',
            render: m => (
              <span className="tabular-nums">
                {m.lastActiveAt ? new Date(m.lastActiveAt).toLocaleTimeString() : '-'}
              </span>
            ),
          },
          {
            key: 'preview',
            label: '最近内容',
            render: m => (
              <span className="group-msg-clamp max-w-xs text-xs text-muted-foreground">
                {m.lastMessagePreview ?? '-'}
              </span>
            ),
          },
        ]}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums">
          共 {filtered.length} 人 · 第 {currentPage} / {totalPages} 页
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={currentPage <= 1}
            onClick={() => setPage(p => Math.max(1, p - 1))}
          >
            上一页
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={currentPage >= totalPages}
            onClick={() => setPage(p => Math.min(totalPages, p + 1))}
          >
            下一页
          </Button>
        </div>
      </div>

      <MemberPersonaSheet
        open={editingMember !== null}
        onOpenChange={open => {
          if (!open) setEditingMember(null);
        }}
        userId={editingMember?.userId ?? null}
        displayName={editingMember?.displayName}
        scopeId={scopeId}
        onUpdated={onPersonaUpdated}
      />
    </div>
  );
}
