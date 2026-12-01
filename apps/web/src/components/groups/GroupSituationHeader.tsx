'use client';

import type { GroupDetail } from '@susuro/contracts';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';

export function GroupSituationHeader({
  detail,
  selectedTopic,
  selectedUserId,
  onToggleTopic,
  onToggleSpeaker,
}: {
  readonly detail: GroupDetail;
  readonly selectedTopic: string;
  readonly selectedUserId: number | null;
  readonly onToggleTopic: (term: string) => void;
  readonly onToggleSpeaker: (userId: number) => void;
}) {
  return (
    <Card>
      <CardContent className="space-y-3 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-2">
            <h2 className="truncate text-base font-semibold text-foreground">
              {detail.groupName ?? detail.scopeId}
            </h2>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {detail.scopeId}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge className={detail.activity.isFlooding ? 'status-badge-danger' : 'status-badge-ok'}>
              {detail.activity.level}
            </Badge>
            <Badge variant="outline">{detail.readOnly ? '只读' : '交互'}</Badge>
            {detail.persona ? <Badge variant="secondary">{detail.persona}</Badge> : null}
            <Badge className={detail.session.busy ? 'status-badge-warn' : 'status-badge-ok'}>
              {detail.session.busy
                ? '思考中'
                : detail.session.hasPrimarySession
                  ? `会话 ${detail.session.turnCount} 轮`
                  : '会话空闲'}
            </Badge>
          </div>
        </div>

        <div className="flex-wrap-balance items-center gap-x-5 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>成员 {detail.memberCount}</span>
          <span>
            消息 1m:{detail.activity.msgs1m} / 5m:{detail.activity.msgs5m} / 15m:{detail.activity.msgs15m}
          </span>
          <span>活跃人 {detail.activity.activeSpeakers5m}</span>
          <span>
            撤回 {detail.activity.recentRecalls5m} · 戳 {detail.activity.recentPokes5m}
          </span>
          <span>时间线 {detail.timelineCount}</span>
        </div>

        {detail.digest.topics.length > 0 || detail.activeSpeakers.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2.5">
            {detail.digest.topics.map(topic => {
              const active = selectedTopic === topic.term;
              return (
                <button
                  key={topic.term}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onToggleTopic(topic.term)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors ${
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-secondary text-secondary-foreground hover:bg-accent'
                  }`}
                >
                  <span>#{topic.term}</span>
                  <span className="tabular-nums opacity-80">{topic.count}</span>
                </button>
              );
            })}

            {detail.activeSpeakers.map(speaker => {
              const active = selectedUserId === speaker.userId;
              return (
                <button
                  key={speaker.userId}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onToggleSpeaker(speaker.userId)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors ${
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border bg-background text-foreground hover:bg-muted'
                  }`}
                >
                  <span>{speaker.displayName}</span>
                  <span className="tabular-nums opacity-70">{speaker.messageCount}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
