'use client';

import { useMemo, useState } from 'react';
import type { FirewallScopeSummary } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';

export function FirewallScopeSidebar({
  scopes,
  selectedId,
  onSelect,
}: {
  readonly scopes: readonly FirewallScopeSummary[];
  readonly selectedId: string;
  readonly onSelect: (scopeId: string) => void;
}) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return scopes;
    return scopes.filter(
      s => s.label.toLowerCase().includes(q) || s.scopeId.toLowerCase().includes(q),
    );
  }, [scopes, query]);

  return (
    <Card className="flex min-h-0 flex-col @5xl/main:col-span-3 @5xl/main:h-full">
      <CardHeader className="shrink-0 space-y-2 border-b pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>策略作用域</CardTitle>
          <Badge variant="secondary" className="tabular-nums">
            {filtered.length}
          </Badge>
        </div>
        <search>
          <Input
            type="search"
            aria-label="筛选策略作用域"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索群号 / 名称"
          />
        </search>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 flex-col px-0 pb-0">
        <ScrollArea className="max-h-72 min-h-0 flex-1 @5xl/main:max-h-none">
          <ul className="divide-y divide-border">
            {filtered.map(scope => {
              const selected = scope.scopeId === selectedId;
              return (
                <li key={scope.scopeId}>
                  <button
                    type="button"
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => onSelect(scope.scopeId)}
                    className={`flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                      selected ? 'bg-accent/70' : 'hover:bg-muted/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {scope.label}
                      </span>
                      <Badge className={scope.enabled ? 'status-badge-ok' : 'status-badge-danger'}>
                        {scope.enabled ? '开' : '关'}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                      {scope.scopeType !== 'global' ? (
                        <Badge
                          variant={scope.hasOverride ? 'secondary' : 'outline'}
                          className="px-1.5 py-0 text-[10px]"
                        >
                          {scope.hasOverride ? `独立 (${scope.overrideFieldCount})` : '继承全局'}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          基准
                        </Badge>
                      )}

                      {scope.blockedCount > 0 ? (
                        <Badge className="status-badge-danger px-1.5 py-0 text-[10px]">
                          拦截 {scope.blockedCount}
                        </Badge>
                      ) : null}
                      {scope.modifiedCount > 0 ? (
                        <Badge className="status-badge-warn px-1.5 py-0 text-[10px]">
                          改写 {scope.modifiedCount}
                        </Badge>
                      ) : null}
                      {scope.flaggedCount > 0 ? (
                        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                          标记 {scope.flaggedCount}
                        </Badge>
                      ) : null}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        </ScrollArea>
      </CardContent>
    </Card>
  );
}
