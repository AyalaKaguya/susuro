'use client';

import Link from 'next/link';
import { useCallback, useMemo, useRef, useState } from 'react';
import type { GroupDetail, GroupSummary, GroupTimelineItem } from '@susuro/contracts';
import { Plus, Terminal, Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AdmissionConfigCard } from '@/components/AdmissionConfigCard';
import {
  ListField,
  NumberField,
  SwitchField,
  TextField,
} from '@/components/ConfigFields';
import { JsonDialog } from '@/components/JsonDialog';
import { WakeWordSettings } from '@/components/WakeWordSettings';
import { GroupListSidebar } from '@/components/groups/GroupListSidebar';
import { GroupPeoplePanel } from '@/components/groups/GroupPeoplePanel';
import { GroupSituationHeader } from '@/components/groups/GroupSituationHeader';
import { GroupTimelinePanel } from '@/components/groups/GroupTimelinePanel';
import { GroupTopicsPanel } from '@/components/groups/GroupTopicsPanel';
import { apiFetch } from '@/lib/api';
import { getConnectionSnapshot, useConnectionState } from '@/lib/connection';
import { useCachedApiState } from '@/lib/use-cached-api-state';
import {
  asArr,
  asBool,
  asNum,
  asObj,
  asStr,
  useConfigEditor,
} from '@/lib/use-config-editor';
import { useLiveSync } from '@/lib/use-live-sync';

type CockpitTab = 'timeline' | 'people' | 'topics' | 'policy';
const GROUPS_PATH = '/api/groups';

function GroupsContent() {
  const { version } = useConnectionState();
  const [groups] = useCachedApiState<GroupSummary[]>(GROUPS_PATH);
  const [requestedGroup, setRequestedGroup] = useState('');
  const [pageTab, setPageTab] = useState<'situation' | 'config'>('situation');
  const [activeTab, setActiveTab] = useState<CockpitTab>('timeline');
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null);
  const [selectedTopic, setSelectedTopic] = useState('');
  const [inspectItem, setInspectItem] = useState<GroupTimelineItem | null>(null);
  const [newGroupId, setNewGroupId] = useState('');
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<{ scopeId: string; message: string } | null>(null);
  const [olderTimeline, setOlderTimeline] = useState<{
    readonly scopeId: string;
    readonly items: readonly GroupTimelineItem[];
    readonly hasMore: boolean;
    readonly oldestTs: number | null;
  } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const selectedId = (groups?.some(group => group.scopeId === requestedGroup) ? requestedGroup : groups?.[0]?.scopeId) ?? '';
  const detailPath = selectedId ? `/api/groups/${encodeURIComponent(selectedId)}?limit=80` : null;
  const [detail] = useCachedApiState<GroupDetail>(detailPath);
  const editingConfig = pageTab === 'config' || activeTab === 'policy';
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  const {
    draft,
    syncState,
    errorMsg: configError,
    updateField,
    updateFields,
  } = useConfigEditor({ enabled: editingConfig });

  const syncList = useCallback(async () => {
    try {
      const list = await apiFetch<GroupSummary[]>(GROUPS_PATH, { reuseRecent: true });
      if (getConnectionSnapshot().version !== version) return;
      setRequestedGroup(current => list.some(group => group.scopeId === current) ? current : list[0]?.scopeId ?? '');
      setListError(null);
    } catch (err) {
      if (getConnectionSnapshot().version === version) setListError(err instanceof Error ? err.message : String(err));
    }
  }, [version]);

  useLiveSync(syncList, {
    enabled: pageTab === 'situation',
    eventTypes: ['connection', 'inbound', 'outbound', 'config', 'runtime'],
    intervalMs: 30_000,
  });

  const syncDetail = useCallback(async () => {
    if (!detailPath) return;
    try {
      await apiFetch<GroupDetail>(detailPath, { reuseRecent: true });
      if (getConnectionSnapshot().version === version && selectedRef.current === selectedId) setDetailError(null);
    } catch (err) {
      if (getConnectionSnapshot().version === version && selectedRef.current === selectedId) {
        setDetailError({ scopeId: selectedId, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }, [detailPath, selectedId, version]);

  useLiveSync(syncDetail, {
    enabled: pageTab === 'situation' && detailPath !== null,
    key: detailPath ?? '',
    scopeId: selectedId || undefined,
    eventTypes: ['connection', 'inbound', 'outbound', 'config', 'runtime'],
    intervalMs: 30_000,
  });

  const handleSelectGroup = (scopeId: string) => {
    setRequestedGroup(scopeId);
    setSelectedUserId(null);
    setSelectedTopic('');
    setOlderTimeline(null);
  };

  const mergedTimeline = useMemo(() => {
    if (!detail) return [];
    const extra = olderTimeline?.scopeId === detail.scopeId ? olderTimeline.items : [];
    if (extra.length === 0) return detail.timeline;
    const seen = new Set(detail.timeline.map(item => item.id));
    return [...extra.filter(item => !seen.has(item.id)), ...detail.timeline];
  }, [detail, olderTimeline]);

  const effectiveHasMoreOlder = detail
    ? (olderTimeline?.scopeId === detail.scopeId ? olderTimeline.hasMore : Boolean(detail.hasMoreTimeline))
    : false;

  const handleLoadOlder = useCallback(async () => {
    if (!detail || loadingOlder || !effectiveHasMoreOlder) return;
    const cursorTs = olderTimeline?.scopeId === detail.scopeId
      ? olderTimeline.oldestTs
      : (detail.oldestTimelineTs ?? detail.timeline[0]?.ts ?? null);
    if (!cursorTs) return;
    setLoadingOlder(true);
    try {
      const older = await apiFetch<GroupDetail>(
        `/api/groups/${encodeURIComponent(detail.scopeId)}?limit=80&beforeTs=${cursorTs}`,
      );
      setOlderTimeline(prev => {
        const existing = prev?.scopeId === detail.scopeId ? prev.items : [];
        const seen = new Set(existing.map(item => item.id));
        const combined = [...older.timeline.filter(item => !seen.has(item.id)), ...existing];
        return {
          scopeId: detail.scopeId,
          items: combined,
          hasMore: Boolean(older.hasMoreTimeline),
          oldestTs: older.oldestTimelineTs ?? combined[0]?.ts ?? null,
        };
      });
    } catch (err) {
      setDetailError({ scopeId: detail.scopeId, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoadingOlder(false);
    }
  }, [detail, loadingOlder, effectiveHasMoreOlder, olderTimeline]);

  const speakerFilter = useMemo(() => {
    if (selectedUserId === null || !detail) return null;
    const member = detail.members.find(m => m.userId === selectedUserId);
    const active = detail.activeSpeakers.find(s => s.userId === selectedUserId);
    return {
      userId: selectedUserId,
      label: member?.displayName ?? active?.displayName ?? `QQ:${selectedUserId}`,
    };
  }, [selectedUserId, detail]);

  const toggleSpeaker = (userId: number) => {
    setSelectedUserId(prev => (prev === userId ? null : userId));
    setActiveTab('timeline');
  };

  const toggleTopic = (term: string) => {
    setSelectedTopic(prev => (prev === term ? '' : term));
    setActiveTab('timeline');
  };

  const awarenessCfg = asObj(draft?.awareness);
  const humanlikeCfg = asObj(draft?.humanlike);
  const groupOverrides = asObj(draft?.groups);
  const selectedGroupCfg = asObj(groupOverrides[selectedId]);
  const selectedGroupAwareness = asObj(selectedGroupCfg.awareness);
  const selectedGroupHumanlike = asObj(selectedGroupCfg.humanlike);
  const currentDetailError = detailError?.scopeId === selectedId ? detailError.message : null;
  const error = listError ?? currentDetailError ?? (editingConfig ? configError : null);

  return (
    <Tabs
      value={pageTab}
      onValueChange={value => setPageTab(value as 'situation' | 'config')}
      className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="situation">群态势</TabsTrigger>
          <TabsTrigger value="config">态势与群配置</TabsTrigger>
        </TabsList>
        <div className="flex items-center gap-2">
          {selectedId ? (
            <Link
              href={`/agent?scopeId=${encodeURIComponent(selectedId)}`}
              className={buttonVariants({ size: 'sm', variant: 'outline' })}
            >
              <Terminal className="size-3.5" aria-hidden="true" />
              实时工作台
            </Link>
          ) : null}
          {editingConfig ? <Badge
            className={
              syncState === 'synced'
                ? 'status-badge-ok'
                : syncState === 'error'
                  ? 'status-badge-danger'
                  : 'status-badge-warn'
            }
          >
            {syncState === 'synced' ? '已同步' : syncState === 'error' ? '校验失败' : '同步中'}
          </Badge> : null}
        </div>
      </div>

      {error ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <TabsContent value="situation" className="mt-0 flex min-h-0 flex-1 flex-col">
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 @5xl/main:grid-cols-12">
          {groups ? <GroupListSidebar
            groups={groups}
            selectedId={selectedId}
            onSelect={handleSelectGroup}
          /> : (
            <Card className="@5xl/main:col-span-4">
              <CardHeader><CardTitle>群列表</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                {listError ? (
                  <Button variant="outline" size="sm" onClick={() => void syncList()}>重新加载</Button>
                ) : (
                  <div aria-label="正在加载群列表" role="status" className="space-y-3">
                    <Skeleton className="h-10" />
                    <Skeleton className="h-12" />
                    <Skeleton className="h-12" />
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {detail ? (
            <div className="flex min-h-0 flex-col gap-4 @5xl/main:col-span-8 @5xl/main:h-full">
              <div className="shrink-0">
                <GroupSituationHeader
                  detail={detail}
                  selectedTopic={selectedTopic}
                  selectedUserId={selectedUserId}
                  onToggleTopic={toggleTopic}
                  onToggleSpeaker={toggleSpeaker}
                />
              </div>

              <Card className="flex min-h-0 flex-1 flex-col">
                <Tabs
                  value={activeTab}
                  onValueChange={v => setActiveTab(v as CockpitTab)}
                  className="flex min-h-0 flex-1 flex-col gap-0"
                >
                  <div className="shrink-0 border-b border-border px-4 py-2.5">
                    <TabsList>
                      <TabsTrigger value="timeline">
                        对话实况 ({mergedTimeline.length})
                      </TabsTrigger>
                      <TabsTrigger value="people">
                        参与成员 ({detail.members.length})
                      </TabsTrigger>
                      <TabsTrigger value="topics">
                        话题与脉络 ({detail.digest.topics.length + detail.threads.length})
                      </TabsTrigger>
                      <TabsTrigger value="policy">群策略</TabsTrigger>
                    </TabsList>
                  </div>

                  <TabsContent value="timeline" className="mt-0 flex min-h-0 flex-1 flex-col">
                    <GroupTimelinePanel
                      scopeId={detail.scopeId}
                      readOnly={detail.readOnly}
                      timeline={mergedTimeline}
                      hasMoreOlder={effectiveHasMoreOlder}
                      loadingOlder={loadingOlder}
                      onLoadOlder={handleLoadOlder}
                      speakerFilter={speakerFilter}
                      topicFilter={selectedTopic}
                      onClearSpeakerFilter={() => setSelectedUserId(null)}
                      onClearTopicFilter={() => setSelectedTopic('')}
                      onSelectSpeaker={toggleSpeaker}
                      onInspectItem={item => setInspectItem(item)}
                      onAfterSend={async () => { await Promise.all([syncList(), syncDetail()]); }}
                    />
                  </TabsContent>

                  <TabsContent value="people" className="mt-0 flex min-h-0 flex-1 flex-col">
                    <ScrollArea className="min-h-0 flex-1">
                      <GroupPeoplePanel
                        scopeId={detail.scopeId}
                        members={detail.members}
                        onFilterByMember={userId => {
                          setSelectedUserId(userId);
                          setActiveTab('timeline');
                        }}
                        onPersonaUpdated={() => {
                          void syncDetail();
                        }}
                      />
                    </ScrollArea>
                  </TabsContent>

                  <TabsContent value="topics" className="mt-0 flex min-h-0 flex-1 flex-col">
                    <ScrollArea className="min-h-0 flex-1">
                      <GroupTopicsPanel
                        detail={detail}
                        onFilterByTopic={term => {
                          setSelectedTopic(term);
                          setActiveTab('timeline');
                        }}
                      />
                    </ScrollArea>
                  </TabsContent>

                  <TabsContent value="policy" className="mt-0 flex min-h-0 flex-1 flex-col">
                    <ScrollArea className="min-h-0 flex-1">
                      <div className="space-y-4 p-4">
                    {draft ? (
                      <>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <SwitchField
                            label="read_only"
                            checked={asBool(selectedGroupCfg.read_only, detail.readOnly)}
                            onChange={v => updateField(['groups', selectedId, 'read_only'], v, true)}
                          />
                          <SwitchField
                            label="awareness.ambient_enabled"
                            checked={asBool(selectedGroupAwareness.ambient_enabled, false)}
                            onChange={v =>
                              updateField(['groups', selectedId, 'awareness', 'ambient_enabled'], v, true)
                            }
                          />
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <NumberField
                            label="awareness.follow_up_window_ms"
                            allowEmpty
                            value={asNum(selectedGroupAwareness.follow_up_window_ms)}
                            min={0}
                            max={600000}
                            onChange={v =>
                              updateField(['groups', selectedId, 'awareness', 'follow_up_window_ms'], v)
                            }
                          />
                          <TextField
                            label="persona"
                            value={asStr(selectedGroupCfg.persona)}
                            onChange={v =>
                              updateField(['groups', selectedId, 'persona'], v.trim() || undefined)
                            }
                          />
                        </div>
                          <WakeWordSettings key={selectedId} awareness={selectedGroupAwareness} inherited={awarenessCfg}
                            path={['groups', selectedId, 'awareness']} updateFields={updateFields} />
                          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                              <span className="font-medium">拟人化人格层</span>
                              <Badge
                                className={
                                  (selectedGroupHumanlike.enabled !== undefined
                                    ? asBool(selectedGroupHumanlike.enabled, false)
                                    : asBool(humanlikeCfg.enabled, false))
                                    ? 'status-badge-ok'
                                    : ''
                                }
                              >
                                {(selectedGroupHumanlike.enabled !== undefined
                                  ? asBool(selectedGroupHumanlike.enabled, false)
                                  : asBool(humanlikeCfg.enabled, false))
                                  ? '已开启'
                                  : '已关闭'}
                              </Badge>
                              <Badge variant="outline">
                                {Object.keys(selectedGroupHumanlike).length > 0 ? '独立覆写' : '继承全局'}
                              </Badge>
                            </div>
                            <Button
                              nativeButton={false}
                              size="sm"
                              variant="outline"
                              render={<Link href={`/firewall/humanlike?scope=${encodeURIComponent(selectedId)}`} />}
                            >
                              在防火墙流程中配置
                            </Button>
                          </div>
                      </>
                    ) : !configError ? <Skeleton aria-label="正在加载群策略" role="status" className="h-24" /> : null}
                      </div>
                    </ScrollArea>
                  </TabsContent>
                </Tabs>
              </Card>
            </div>
          ) : (
            <Card className="flex min-h-64 items-center justify-center text-sm text-muted-foreground @5xl/main:col-span-8">
              {currentDetailError ? (
                <Button variant="outline" size="sm" onClick={() => void syncDetail()}>重新加载群会话</Button>
              ) : selectedId ? (
                <div className="w-full space-y-3 px-4" aria-label="正在加载群会话" role="status">
                  <Skeleton className="h-8 w-1/3" />
                  <Skeleton className="h-24" />
                </div>
              ) : '选择群会话'}
            </Card>
          )}
        </div>
      </TabsContent>

      <TabsContent value="config" className="mt-0 flex min-h-0 flex-1 flex-col">
        {draft ? (
          <ScrollArea className="min-h-0 flex-1">
            <div className="flex flex-col gap-4">
              <AdmissionConfigCard draft={draft} updateFields={updateFields} />

              <Card>
              <CardHeader>
                <CardTitle>全局态势感知</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <SwitchField
                  label="ambient_enabled"
                  checked={asBool(awarenessCfg.ambient_enabled, false)}
                  onChange={v => updateField(['awareness', 'ambient_enabled'], v, true)}
                />
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <NumberField
                    label="roster_ttl_ms"
                    value={asNum(awarenessCfg.roster_ttl_ms, 600000)}
                    min={10000}
                    max={86400000}
                    onChange={v => updateField(['awareness', 'roster_ttl_ms'], v)}
                  />
                  <NumberField
                    label="flood_msgs_per_min"
                    value={asNum(awarenessCfg.flood_msgs_per_min, 25)}
                    min={3}
                    max={500}
                    onChange={v => updateField(['awareness', 'flood_msgs_per_min'], v)}
                  />
                  <NumberField
                    label="max_reply_chain_depth"
                    value={asNum(awarenessCfg.max_reply_chain_depth, 5)}
                    min={1}
                    max={20}
                    onChange={v => updateField(['awareness', 'max_reply_chain_depth'], v)}
                  />
                  <NumberField
                    label="follow_up_window_ms"
                    value={asNum(awarenessCfg.follow_up_window_ms, 45000)}
                    min={0}
                    max={600000}
                    onChange={v => updateField(['awareness', 'follow_up_window_ms'], v)}
                  />
                  <NumberField
                    label="follow_up_cooldown_ms"
                    value={asNum(awarenessCfg.follow_up_cooldown_ms, 15000)}
                    min={0}
                    max={600000}
                    onChange={v => updateField(['awareness', 'follow_up_cooldown_ms'], v)}
                  />
                  <NumberField
                    label="ambient_cooldown_ms"
                    value={asNum(awarenessCfg.ambient_cooldown_ms, 120000)}
                    min={1000}
                    max={3600000}
                    onChange={v => updateField(['awareness', 'ambient_cooldown_ms'], v)}
                  />
                  <NumberField
                    label="ambient_max_per_10m"
                    value={asNum(awarenessCfg.ambient_max_per_10m, 3)}
                    min={0}
                    max={100}
                    onChange={v => updateField(['awareness', 'ambient_max_per_10m'], v)}
                  />
                </div>
                <ListField
                  label="ambient_keywords"
                  values={asArr<string>(awarenessCfg.ambient_keywords)}
                  onChange={v => updateField(['awareness', 'ambient_keywords'], v)}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle>群配置覆盖</CardTitle>
                <div className="flex items-center gap-2">
                  <Input
                    className="w-44"
                    value={newGroupId}
                    placeholder="群号"
                    onChange={e => setNewGroupId(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      const clean = newGroupId.trim();
                      if (!clean || groupOverrides[clean]) return;
                      updateField(['groups', clean], { read_only: false }, true);
                      setNewGroupId('');
                    }}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    添加群覆盖
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="grid gap-4 lg:grid-cols-2">
                {Object.entries(groupOverrides).map(([scopeId, rawGroup]) => {
                  const g = asObj(rawGroup);
                  const gAwareness = asObj(g.awareness);
                  return (
                    <Card key={scopeId}>
                      <CardHeader className="flex flex-row items-center justify-between gap-2">
                        <CardTitle className="text-sm">{scopeId}</CardTitle>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => updateField(['groups', scopeId], undefined, true)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          删除
                        </Button>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        <div className="grid gap-2 sm:grid-cols-2">
                          <SwitchField
                            label="read_only"
                            checked={asBool(g.read_only, false)}
                            onChange={v => updateField(['groups', scopeId, 'read_only'], v, true)}
                          />
                          <SwitchField
                            label="awareness.ambient_enabled"
                            checked={asBool(gAwareness.ambient_enabled, false)}
                            onChange={v =>
                              updateField(['groups', scopeId, 'awareness', 'ambient_enabled'], v, true)
                            }
                          />
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <NumberField
                            label="follow_up_window_ms"
                            allowEmpty
                            value={asNum(gAwareness.follow_up_window_ms)}
                            min={0}
                            max={600000}
                            onChange={v =>
                              updateField(['groups', scopeId, 'awareness', 'follow_up_window_ms'], v)
                            }
                          />
                          <TextField
                            label="persona"
                            value={asStr(g.persona)}
                            onChange={v =>
                              updateField(['groups', scopeId, 'persona'], v.trim() || undefined)
                            }
                          />
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </CardContent>
            </Card>
            </div>
          </ScrollArea>
        ) : !configError ? <Skeleton aria-label="正在加载群配置" role="status" className="h-40" /> : null}
      </TabsContent>

      <JsonDialog
        open={Boolean(inspectItem)}
        title="消息详情"
        payload={inspectItem}
        onClose={() => setInspectItem(null)}
      />
    </Tabs>
  );
}

export default function GroupsPage() {
  const { version } = useConnectionState();
  return <GroupsContent key={version} />;
}
