'use client';

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { DirectorySearchResponse } from '@susuro/contracts';
import { ChevronDown, Plus, Search, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { apiFetch } from '@/lib/api';

interface OptionItem {
  readonly id: number;
  readonly name: string;
  readonly sub?: string;
}

export function DirectoryPicker({
  mode,
  label,
  values,
  onChange,
  placeholder,
}: {
  readonly mode: 'group' | 'user';
  readonly label: string;
  readonly values: readonly number[];
  readonly onChange: (next: number[]) => void;
  readonly placeholder?: string;
}) {
  const [manualId, setManualId] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<readonly OptionItem[]>([]);
  const [nameMap, setNameMap] = useState<ReadonlyMap<number, string>>(() => new Map());
  const inputId = useId();

  const fetchOptions = useCallback(
    async (q: string, limit: number) => {
      try {
        const res = await apiFetch<DirectorySearchResponse>(
          `/api/directory/search?type=${mode}&q=${encodeURIComponent(q)}&limit=${limit}`,
        );
        const list: OptionItem[] = mode === 'group'
          ? res.groups.map(g => ({
              id: g.groupId,
              name: g.groupName,
              sub: g.memberCount !== undefined ? `${g.memberCount} 人` : undefined,
            }))
          : res.users.map(u => ({
              id: u.userId,
              name: u.displayName,
              sub: u.isFriend ? '好友' : u.groups.length ? `群 ${u.groups[0]}` : undefined,
            }));
        setSuggestions(list);
        setNameMap(prev => {
          const next = new Map(prev);
          for (const item of list) {
            next.set(item.id, item.name);
          }
          return next;
        });
      } catch {
        // Ignore transient search error
      }
    },
    [mode],
  );

  useEffect(() => {
    void fetchOptions('', 80);
  }, [fetchOptions]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      void fetchOptions(searchQuery.trim(), 20);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [open, searchQuery, fetchOptions]);

  const selectedSet = useMemo(() => new Set(values), [values]);

  const addId = (id: number) => {
    if (!Number.isInteger(id) || id <= 0 || selectedSet.has(id)) return;
    onChange([...values, id]);
    setManualId('');
  };

  const addManual = () => {
    const clean = manualId.trim();
    if (!/^[1-9]\d*$/u.test(clean)) return;
    const parsed = Number(clean);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      addId(parsed);
    }
  };

  const removeId = (id: number) => {
    onChange(values.filter(v => v !== id));
  };

  const visibleSuggestions = useMemo(
    () => suggestions.filter(s => !selectedSet.has(s.id)).slice(0, 20),
    [suggestions, selectedSet],
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={inputId}>{label}</Label>
        <Badge variant="outline" className="font-mono text-[10px] tabular-nums">
          {values.length}
        </Badge>
      </div>

      <div className="flex items-center gap-1.5">
        <Input
          id={inputId}
          value={manualId}
          placeholder={placeholder ?? (mode === 'group' ? '输入群号' : '输入 QQ 号')}
          onChange={e => setManualId(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addManual();
            }
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!/^[1-9]\d*$/u.test(manualId.trim())}
          onClick={addManual}
          aria-label={`添加 ${label}`}
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </Button>

        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger render={<Button type="button" size="sm" variant="outline" />}>
            <span>从实体选择</span>
            <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 p-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                className="pl-8"
                aria-label={`检索 ${label}`}
                placeholder={mode === 'group' ? '搜索群名 / 群号' : '搜索昵称 / QQ'}
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
              />
            </div>
            <ScrollArea className="max-h-56">
              {visibleSuggestions.length === 0 ? (
                <div className="py-4 text-center text-xs text-muted-foreground">无匹配项</div>
              ) : (
                <ul className="divide-y divide-border/50">
                  {visibleSuggestions.map(item => (
                    <li key={item.id}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-auto w-full justify-between px-2 py-1.5 text-xs font-normal"
                        onClick={() => addId(item.id)}
                      >
                        <span className="truncate font-medium text-foreground">{item.name}</span>
                        <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                          {item.sub ? <span>{item.sub}</span> : null}
                          <span>{item.id}</span>
                        </span>
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </ScrollArea>
          </PopoverContent>
        </Popover>
      </div>

      {values.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {values.map(id => {
            const name = nameMap.get(id);
            return (
              <Badge key={id} variant="secondary" className="gap-1 px-2 py-0.5 text-xs">
                <span className="tabular-nums">
                  {name && name !== `QQ ${id}` && name !== `群 ${id}` ? `${name} (${id})` : id}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`移除 ${id}`}
                  className="size-4 p-0 text-muted-foreground hover:text-destructive"
                  onClick={() => removeId(id)}
                >
                  <X className="size-3" aria-hidden="true" />
                </Button>
              </Badge>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
