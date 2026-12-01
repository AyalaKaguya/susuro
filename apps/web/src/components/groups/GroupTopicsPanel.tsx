'use client';

import type { GroupDetail } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function GroupTopicsPanel({
  detail,
  onFilterByTopic,
}: {
  readonly detail: GroupDetail;
  readonly onFilterByTopic: (term: string) => void;
}) {
  return (
    <div className="space-y-4 p-4">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">高频话题</CardTitle>
          <div className="flex flex-wrap gap-1.5 text-xs tabular-nums">
            <Badge variant="outline">提问 {detail.digest.recentQuestionCount}</Badge>
            <Badge variant="outline">Bot回复 {detail.digest.botReplyCount}</Badge>
            <Badge variant="outline">图片 {detail.digest.imageCount}</Badge>
          </div>
        </CardHeader>
        <CardContent>
          {detail.digest.topics.length === 0 ? (
            <div className="text-sm text-muted-foreground">暂无高频关键词</div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {detail.digest.topics.map(t => (
                <button
                  key={t.term}
                  type="button"
                  onClick={() => onFilterByTopic(t.term)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent"
                >
                  <span>#{t.term}</span>
                  <Badge variant="outline" className="px-1.5 py-0 text-[10px] tabular-nums">
                    {t.count}
                  </Badge>
                </button>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">回复脉络</CardTitle>
        </CardHeader>
        <CardContent>
          {detail.threads.length === 0 ? (
            <div className="text-sm text-muted-foreground">暂无引用回复链</div>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {detail.threads.map(th => (
                <li key={th.rootMessageId} className="space-y-1.5 px-3 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{th.rootSpeaker}</span>
                    <div className="flex items-center gap-1.5">
                      <Badge variant="secondary" className="text-[10px] tabular-nums">
                        {th.replyCount} 回复
                      </Badge>
                      <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                        {formatClock(th.lastTs)}
                      </span>
                    </div>
                  </div>
                  <div className="text-xs text-muted-foreground">{th.rootText}</div>
                  <div className="flex flex-wrap gap-1">
                    {th.participants.map(p => (
                      <Badge key={p} variant="outline" className="px-1.5 py-0 text-[10px]">
                        {p}
                      </Badge>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {detail.extensions.map(slot => (
        <Card key={slot.key}>
          <CardHeader>
            <CardTitle className="text-sm">{slot.title}</CardTitle>
          </CardHeader>
          <CardContent>
            {slot.kind === 'kv' && slot.items ? (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {slot.items.map(item => (
                  <div
                    key={item.label}
                    className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs"
                  >
                    <span className="text-muted-foreground">{item.label}</span>
                    <Badge
                      className={
                        item.tone === 'ok'
                          ? 'status-badge-ok'
                          : item.tone === 'warn'
                            ? 'status-badge-warn'
                            : undefined
                      }
                      variant={item.tone === 'default' || !item.tone ? 'outline' : undefined}
                    >
                      {item.value}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : slot.kind === 'tags' && slot.tags ? (
              <div className="flex flex-wrap gap-1.5">
                {slot.tags.map(tag => (
                  <Badge key={tag} variant="secondary">
                    {tag}
                  </Badge>
                ))}
              </div>
            ) : (
              <pre className="code-block">{JSON.stringify(slot.data ?? null, null, 2)}</pre>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
