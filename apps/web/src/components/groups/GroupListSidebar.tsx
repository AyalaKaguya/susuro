'use client';

import { useMemo, useState } from 'react';
import type { GroupSummary } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function GroupListSidebar({
  groups,
  selectedId,
  onSelect,
}: {
  readonly groups: readonly GroupSummary[];
  readonly selectedId: string;
  readonly onSelect: (scopeId: string) => void;
}) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(g => {
      if (g.scopeId.toLowerCase().includes(q)) return true;
      if (g.groupName?.toLowerCase().includes(q)) return true;
      if (g.headline.toLowerCase().includes(q)) return true;
      if (g.topics.some(t => t.term.toLowerCase().includes(q))) return true;
      return g.activeSpeakers.some(s => s.displayName.toLowerCase().includes(q));
    });
  }, [groups, query]);

  return (
    <Card className="flex min-h-0 flex-col @5xl/main:col-span-4 @5xl/main:h-full">
      <CardHeader className="shrink-0 space-y-2 border-b pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>群列表</CardTitle>
          <Badge variant="secondary" className="tabular-nums">
            {filtered.length}
          </Badge>
        </div>
        <search>
          <Input
            type="search"
            aria-label="筛选群"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索群号 / 名称 / 话题"
          />
        </search>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col px-0 pb-0">
        {filtered.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">暂无群会话</div>
        ) : (
          <ScrollArea className="max-h-72 min-h-0 flex-1 @5xl/main:max-h-none">
            <ul className="divide-y divide-border">
              {filtered.map(group => {
                const selected = group.scopeId === selectedId;
                return (
                  <li key={group.scopeId}>
                    <button
                      type="button"
                      aria-current={selected ? 'true' : undefined}
                      className={`flex w-full flex-col gap-2 px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                        selected ? 'bg-accent/70' : 'hover:bg-muted/50'
                      }`}
                      onClick={() => onSelect(group.scopeId)}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-foreground">
                            {group.groupName ?? group.scopeId}
                          </div>
                          <div className="font-mono text-[11px] text-muted-foreground tabular-nums">
                            {group.scopeId} · {group.memberCount} 人
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1">
                          {group.sessionBusy ? (
                            <Badge className="status-badge-warn text-[10px]">处理中</Badge>
                          ) : null}
                          {group.readOnly ? (
                            <Badge variant="outline" className="text-[10px]">
                              只读
                            </Badge>
                          ) : null}
                          <Badge
                            className={`text-[10px] ${
                              group.activity.isFlooding ? 'status-badge-danger' : 'status-badge-ok'
                            }`}
                          >
                            {group.activity.level} {group.activity.msgs5m}/5m
                          </Badge>
                        </div>
                      </div>

                      {group.topics.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {group.topics.slice(0, 3).map(t => (
                            <Badge key={t.term} variant="secondary" className="px-1.5 py-0 text-[10px]">
                              #{t.term} {t.count}
                            </Badge>
                          ))}
                        </div>
                      ) : group.headline ? (
                        <div className="truncate text-xs text-foreground/85">{group.headline}</div>
                      ) : null}

                      {group.activeSpeakers.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {group.activeSpeakers.slice(0, 3).map(s => (
                            <Badge
                              key={s.userId}
                              variant="outline"
                              className="max-w-36 truncate px-1.5 py-0 text-[10px]"
                            >
                              {s.displayName} · {s.messageCount}
                            </Badge>
                          ))}
                        </div>
                      ) : null}

                      {group.lastMessage ? (
                        <div className="flex items-start justify-between gap-2 text-xs text-muted-foreground">
                          <span className="group-msg-clamp flex-1">
                            <span className="font-medium text-foreground/90">
                              {group.lastMessage.displayName}:
                            </span>{' '}
                            {group.lastMessage.text}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] tabular-nums">
                            {formatShortTime(group.lastMessage.ts)}
                          </span>
                        </div>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}
