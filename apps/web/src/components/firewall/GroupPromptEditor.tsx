'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DirectorySearchResponse } from '@susuro/contracts';
import { AtSign, ChevronDown, Search, Sparkles } from 'lucide-react';
import { SwitchField } from '@/components/ConfigFields';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Textarea } from '@/components/ui/textarea';
import { apiFetch } from '@/lib/api';

const MAX_GROUP_PROMPT_CHARS = 4000;
const MENTION_TOKEN_RE = /@\{([^{}\r\n]+)\}/gu;

interface MemberOption {
  readonly userId: number;
  readonly displayName: string;
  readonly inCurrentGroup: boolean;
  readonly sub?: string;
}

interface ParsedMentionToken {
  readonly raw: string;
  readonly preview: string;
}

function parseMentionTokens(template: string): ParsedMentionToken[] {
  const tokens: ParsedMentionToken[] = [];
  const seen = new Set<string>();

  for (const match of template.matchAll(MENTION_TOKEN_RE)) {
    const raw = match[0];
    const body = match[1]?.trim() ?? '';
    if (!body || seen.has(raw)) continue;
    seen.add(raw);

    if (body.toLowerCase() === 'bot') {
      tokens.push({ raw, preview: '@Susuro(bot)' });
      continue;
    }

    const explicitMatch = /^(.+?)\|([1-9]\d{4,15})$/u.exec(body);
    if (explicitMatch) {
      tokens.push({ raw, preview: `@${explicitMatch[1]!.trim()}(u*)` });
      continue;
    }

    const idOnlyMatch = /^(?:qq:)?([1-9]\d{4,15})$/iu.exec(body);
    if (idOnlyMatch) {
      tokens.push({ raw, preview: `@u* (${idOnlyMatch[1]!})` });
      continue;
    }

    tokens.push({ raw, preview: `@${body}(按群名片匹配 u*)` });
  }

  return tokens;
}

export function GroupPromptEditor({
  scopeId,
  enabled,
  prompt,
  onUpdateField,
}: {
  readonly scopeId?: string;
  readonly enabled: boolean;
  readonly prompt: string;
  readonly onUpdateField: (key: string, value: unknown, immediate?: boolean) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [members, setMembers] = useState<readonly MemberOption[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaId = useId();

  const currentValue = draft ?? prompt;
  const changed = draft !== null && draft !== prompt;
  const trimmedLen = currentValue.trim().length;
  const numericGroupId = scopeId && /^[1-9]\d*$/u.test(scopeId) ? Number(scopeId) : undefined;

  const fetchMembers = useCallback(
    async (q: string) => {
      try {
        const res = await apiFetch<DirectorySearchResponse>(
          `/api/directory/search?type=user&q=${encodeURIComponent(q)}&limit=40`,
        );
        const mapped: MemberOption[] = res.users.map(u => {
          const inCurrentGroup = numericGroupId !== undefined && u.groups.includes(numericGroupId);
          return {
            userId: u.userId,
            displayName: u.displayName,
            inCurrentGroup,
            sub: inCurrentGroup
              ? '本群'
              : u.isFriend
                ? '好友'
                : u.groups.length
                  ? `群 ${u.groups[0]}`
                  : undefined,
          };
        });
        mapped.sort((a, b) => Number(b.inCurrentGroup) - Number(a.inCurrentGroup));
        setMembers(mapped);
      } catch {
        // Ignore transient search error while picker is open
      }
    },
    [numericGroupId],
  );

  useEffect(() => {
    if (!pickerOpen) return;
    const timer = window.setTimeout(() => {
      void fetchMembers(searchQuery.trim());
    }, 150);
    return () => window.clearTimeout(timer);
  }, [pickerOpen, searchQuery, fetchMembers]);

  const parsedMentions = useMemo(() => parseMentionTokens(currentValue), [currentValue]);

  const insertTokenAtCursor = (token: string) => {
    const el = textareaRef.current;
    const start = el?.selectionStart ?? currentValue.length;
    const end = el?.selectionEnd ?? start;
    const next = `${currentValue.slice(0, start)}${token}${currentValue.slice(end)}`.slice(0, MAX_GROUP_PROMPT_CHARS);
    setDraft(next);
    setPickerOpen(false);
    window.requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (!target) return;
      const caret = Math.min(next.length, start + token.length);
      target.focus();
      target.setSelectionRange(caret, caret);
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-56 flex-1">
          <SwitchField
            label="group_prompt_enabled（在输入重写前注入群聊特定提示词）"
            checked={enabled}
            onChange={v => onUpdateField('group_prompt_enabled', v, true)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => insertTokenAtCursor('@{bot}')}
          >
            <AtSign className="size-3.5" aria-hidden="true" />
            插入 @{'{bot}'}
          </Button>
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger render={<Button type="button" size="sm" variant="outline" />}>
              <AtSign className="size-3.5" aria-hidden="true" />
              <span>插入群友引用</span>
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
                  aria-label="搜索群成员或实体"
                  placeholder="搜索昵称 / 群名片 / QQ"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
              </div>
              <ScrollArea className="mt-2 max-h-56">
                {members.length === 0 ? (
                  <div className="py-4 text-center text-xs text-muted-foreground">暂无匹配群友</div>
                ) : (
                  <ul className="divide-y divide-border/50">
                    {members.map(member => (
                      <li key={member.userId}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-auto w-full justify-between px-2 py-1.5 text-xs font-normal"
                          onClick={() => insertTokenAtCursor(`@{${member.displayName}|${member.userId}}`)}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">{member.displayName}</span>
                            {member.inCurrentGroup ? (
                              <Badge variant="secondary" className="px-1 py-0 text-[10px]">
                                本群
                              </Badge>
                            ) : member.sub ? (
                              <span className="shrink-0 text-[10px] text-muted-foreground">{member.sub}</span>
                            ) : null}
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                            {member.userId}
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
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={textareaId}>group_prompt（本作用域特定提示词）</Label>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {currentValue.length} / {MAX_GROUP_PROMPT_CHARS}
          </span>
        </div>
        <Textarea
          ref={textareaRef}
          id={textareaId}
          rows={5}
          maxLength={MAX_GROUP_PROMPT_CHARS}
          value={currentValue}
          onChange={e => setDraft(e.target.value)}
          placeholder="例如：本群技术讨论为主；需要代码定位找 @{张三|20001}，发图吐槽时顺便 @{李四}；不要剧透。"
          className="min-h-28 text-sm leading-relaxed"
        />
        <p className="text-xs text-muted-foreground">
          支持特殊引用语法：
          <code className="mx-1 rounded bg-muted px-1 py-0.5 font-mono text-[11px]">@{'{昵称|QQ号}'}</code>
          <code className="mx-1 rounded bg-muted px-1 py-0.5 font-mono text-[11px]">@{'{QQ号}'}</code>
          <code className="mx-1 rounded bg-muted px-1 py-0.5 font-mono text-[11px]">@{'{昵称}'}</code>
          <code className="mx-1 rounded bg-muted px-1 py-0.5 font-mono text-[11px]">@{'{bot}'}</code>
          ——下发给模型前会自动解析并注册为框架成员句柄 <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">@昵称(uN)</code> 供模型 @ 或调用工具。
        </p>
      </div>

      {parsedMentions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-muted/30 p-2.5">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
            <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
            已识别成员引用 ({parsedMentions.length}):
          </span>
          {parsedMentions.map(item => (
            <Badge key={item.raw} variant="outline" className="font-mono text-[11px]">
              {item.raw} → {item.preview}
            </Badge>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={!changed || currentValue.length > MAX_GROUP_PROMPT_CHARS}
          onClick={() => {
            onUpdateField('group_prompt', currentValue, true);
            setDraft(null);
          }}
        >
          保存提示词
        </Button>
        {changed ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
            放弃修改
          </Button>
        ) : null}
        {trimmedLen === 0 ? (
          <span className="text-xs text-muted-foreground">当前为空（将跳过注入）</span>
        ) : null}
      </div>
    </div>
  );
}
