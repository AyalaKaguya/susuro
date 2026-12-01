'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type {
  MemoryModelStatus,
  MemoryScopeDetailResponse,
  MemoryScopeSummary,
  MemoryWindowStrategy,
} from '@susuro/contracts';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronsUpDown,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Square,
  StepForward,
  Users,
} from 'lucide-react';
import { SelectField, TextField } from '@/components/ConfigFields';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';

function formatRelativeClock(ts: number | null): string {
  if (!ts) return '无消息';
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function MemoryHeaderBar({
  scopes,
  selectedScopeId,
  detail,
  modelStatus,
  busy,
  onSelectScope,
  onSync,
  onConsolidate,
  onCancel,
  onReset,
  onToggleAutoConsolidate,
  onToggleRecall,
}: {
  readonly scopes: readonly MemoryScopeSummary[];
  readonly selectedScopeId: string;
  readonly detail: MemoryScopeDetailResponse | null;
  readonly modelStatus: MemoryModelStatus | null;
  readonly busy: boolean;
  readonly onSelectScope: (scopeId: string) => void;
  readonly onSync: () => Promise<void>;
  readonly onConsolidate: (options: {
    readonly action: 'step' | 'all';
    readonly windowStrategy: MemoryWindowStrategy;
    readonly windowSize: number;
    readonly silenceGapMs: number;
  }) => Promise<void>;
  readonly onCancel: () => Promise<void>;
  readonly onReset: () => Promise<void>;
  readonly onToggleAutoConsolidate: (enabled: boolean) => Promise<void>;
  readonly onToggleRecall: (enabled: boolean) => Promise<void>;
}) {
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [scopeQuery, setScopeQuery] = useState('');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const settings = detail?.settings;
  const [windowStrategy, setWindowStrategy] = useState<MemoryWindowStrategy>(settings?.windowStrategy ?? 'silence_gap');
  const [windowSize, setWindowSize] = useState(String(settings?.windowSize ?? 24));
  const [silenceMinutes, setSilenceMinutes] = useState(
    String(Math.round((settings?.silenceGapMs ?? 20 * 60_000) / 60_000)),
  );

  useEffect(() => {
    if (!settings) return;
    setWindowStrategy(settings.windowStrategy);
    setWindowSize(String(settings.windowSize));
    setSilenceMinutes(String(Math.round(settings.silenceGapMs / 60_000)));
  }, [detail?.scope.scopeId, settings]);

  const filteredScopes = useMemo(() => {
    const q = scopeQuery.trim().toLowerCase();
    if (!q) return scopes;
    return scopes.filter(s =>
      s.scopeId.toLowerCase().includes(q)
      || s.label.toLowerCase().includes(q),
    );
  }, [scopes, scopeQuery]);

  const activeScope = detail?.scope ?? scopes.find(s => s.scopeId === selectedScopeId) ?? null;
  const isRunning = activeScope?.status === 'running';
  const hasPending = Boolean(
    activeScope && (
      activeScope.pendingMessages > 0
      || detail?.batches.some(b => b.status === 'failed' || b.status === 'pending')
    ),
  );
  const pct = activeScope && activeScope.totalMessages > 0
    ? Math.min(100, Math.round((activeScope.consolidatedMessages / activeScope.totalMessages) * 100))
    : 0;

  const currentStrategyParams = () => ({
    windowStrategy,
    windowSize: Math.max(5, Math.min(200, Number(windowSize) || 24)),
    silenceGapMs: Math.max(1, Number(silenceMinutes) || 20) * 60_000,
  });

  return (
    <header className="shrink-0 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Left cluster: Scope switcher Popover + inline compact telemetry + non-blocking model pill */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <Popover open={scopeMenuOpen} onOpenChange={setScopeMenuOpen}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-w-full min-w-0 justify-between gap-2 font-medium"
                  disabled={scopes.length === 0}
                />
              }
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate">
                  {activeScope ? activeScope.label : '选择真实会话'}
                </span>
                {activeScope ? (
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    {activeScope.kind === 'private' ? '私聊' : 'QQ群'}
                  </Badge>
                ) : null}
                {activeScope && activeScope.pendingMessages > 0 ? (
                  <Badge variant="secondary" className="shrink-0 text-[10px] tabular-nums">
                    待梳理 {activeScope.pendingMessages}
                  </Badge>
                ) : null}
              </span>
              <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 p-2">
              <div className="space-y-2">
                <search>
                  <Input
                    type="search"
                    aria-label="筛选群聊或私聊"
                    value={scopeQuery}
                    onChange={e => setScopeQuery(e.target.value)}
                    placeholder="搜索群号 / 群名称…"
                    className="h-8 text-xs"
                  />
                </search>
                <div className="max-h-72 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
                  {filteredScopes.length === 0 ? (
                    <div className="px-2 py-6 text-center text-xs text-muted-foreground">暂无匹配会话</div>
                  ) : (
                    <ul className="divide-y divide-border">
                      {filteredScopes.map(scope => {
                        const selected = scope.scopeId === selectedScopeId;
                        return (
                          <li key={scope.scopeId}>
                            <button
                              type="button"
                              aria-current={selected ? 'true' : undefined}
                              onClick={() => {
                                onSelectScope(scope.scopeId);
                                setScopeMenuOpen(false);
                              }}
                              className={`flex w-full flex-col gap-1 rounded-md px-2.5 py-2 text-left transition-colors ${
                                selected ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/50'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {selected ? (
                                    <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                                  ) : null}
                                  <span className="truncate text-xs font-medium">{scope.label}</span>
                                </div>
                                {scope.status === 'running' ? (
                                  <Badge className="status-badge-warn shrink-0 text-[10px]">梳理中</Badge>
                                ) : scope.status === 'failed' ? (
                                  <Badge variant="destructive" className="shrink-0 text-[10px]">异常</Badge>
                                ) : scope.pendingMessages > 0 ? (
                                  <Badge variant="secondary" className="shrink-0 text-[10px] tabular-nums">
                                    待 {scope.pendingMessages}
                                  </Badge>
                                ) : scope.totalMessages > 0 ? (
                                  <Badge variant="outline" className="status-badge-ok shrink-0 text-[10px]">
                                    已同步
                                  </Badge>
                                ) : (
                                  <Badge variant="outline" className="shrink-0 text-[10px]">空</Badge>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                                <span>{scope.kind === 'private' ? '私聊' : 'QQ群'}</span>
                                <span>·</span>
                                <span>{formatRelativeClock(scope.lastMessageAt)}</span>
                                <span>·</span>
                                <span className="inline-flex items-center gap-0.5">
                                  <MessageSquare className="size-3" aria-hidden="true" />
                                  {scope.consolidatedMessages}/{scope.totalMessages}
                                </span>
                                <span>·</span>
                                <span className="inline-flex items-center gap-0.5">
                                  <Users className="size-3" aria-hidden="true" />
                                  {scope.speakerCount}
                                </span>
                                <span>·</span>
                                <span>实体 {scope.entityCount}</span>
                              </div>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </PopoverContent>
          </Popover>

          {activeScope ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
              <span>
                已梳理 {activeScope.consolidatedMessages}/{activeScope.totalMessages} ({pct}%)
              </span>
              {activeScope.pendingMessages > 0 ? (
                <>
                  <span>·</span>
                  <span className="font-medium text-amber-600 dark:text-amber-400">
                    待梳理 {activeScope.pendingMessages}
                  </span>
                </>
              ) : null}
              {modelStatus ? (
                <>
                  <span>·</span>
                  <span className="font-mono text-[11px]">{modelStatus.vectorBackend}</span>
                </>
              ) : null}
            </div>
          ) : null}

          {modelStatus && !modelStatus.ready ? (
            <Link
              href="/models"
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/15 dark:text-amber-300"
            >
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
              未配模型 · 去配置 →
            </Link>
          ) : null}
        </div>

        {/* Right cluster: Recall + Auto-consolidate switches + Primary CTA + Overflow Actions Popover */}
        {activeScope ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <label
              title="触发回复前自动从当前会话记忆中多路召回黑话、成员印象、历史情景与图谱事实"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs text-muted-foreground"
            >
              <Switch
                size="sm"
                checked={activeScope.recallEnabled}
                disabled={busy}
                aria-label="主动召回"
                onCheckedChange={checked => void onToggleRecall(checked)}
              />
              <span className={activeScope.recallEnabled ? 'font-medium text-foreground' : undefined}>
                主动召回
              </span>
            </label>

            <label
              title={activeScope.ingestEnabled ? '满足条数窗口或静默间隔时自动梳理' : '请先在防火墙开启 memory_ingest_enabled'}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs text-muted-foreground"
            >
              <Switch
                size="sm"
                checked={activeScope.autoConsolidate}
                disabled={busy || !activeScope.ingestEnabled}
                aria-label="自动处理"
                onCheckedChange={checked => void onToggleAutoConsolidate(checked)}
              />
              <span className={activeScope.autoConsolidate ? 'font-medium text-foreground' : undefined}>
                自动处理
              </span>
            </label>

            {isRunning ? (
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void onCancel()}>
                <Square className="size-3.5" aria-hidden="true" /> 停止
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={busy || !hasPending || !modelStatus?.ready}
                onClick={() => void onConsolidate({ action: 'all', ...currentStrategyParams() })}
              >
                {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
                增量梳理
              </Button>
            )}

            <Popover open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
              <PopoverTrigger
                render={
                  <Button type="button" size="sm" variant="outline" aria-label="更多记忆操作" />
                }
              >
                <MoreHorizontal className="size-3.5" aria-hidden="true" />
                更多
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 space-y-1.5 p-2 text-xs">
                <div className="flex flex-col gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    disabled={busy || isRunning}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void onSync();
                    }}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" /> 同步最新消息
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    disabled={busy || isRunning || !hasPending || !modelStatus?.ready}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void onConsolidate({ action: 'step', ...currentStrategyParams() });
                    }}
                  >
                    <StepForward className="size-3.5" aria-hidden="true" /> 单步梳理 1 批
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setConfirmReset(false);
                      setSettingsOpen(true);
                    }}
                  >
                    <Settings2 className="size-3.5" aria-hidden="true" /> 切分策略与重建…
                  </Button>
                </div>

                <Separator />

                <div className="flex flex-col gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    render={<Link href={`/firewall/memory_ingest?scope=${encodeURIComponent(activeScope.scopeId)}`} />}
                    nativeButton={false}
                  >
                    <ShieldCheck className="size-3.5 text-primary" aria-hidden="true" />
                    防火墙 08 记忆策略
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    render={<Link href="/models" />}
                    nativeButton={false}
                  >
                    {modelStatus?.ready ? (
                      <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden="true" />
                    ) : (
                      <AlertTriangle className="size-3.5 text-amber-600" aria-hidden="true" />
                    )}
                    网关模型设置
                  </Button>
                </div>

                {modelStatus ? (
                  <div className="rounded-md bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground space-y-0.5">
                    <div className="truncate font-medium text-foreground">
                      {modelStatus.ready
                        ? `${modelStatus.llmProviderName ?? modelStatus.llmProviderId} / ${modelStatus.llmModel}`
                        : '未配置 Memory 模型'}
                    </div>
                    <div className="truncate font-mono text-[10px]">
                      向量：{modelStatus.embeddingModel ?? '本地 128d 余弦'} ({modelStatus.vectorBackend})
                    </div>
                  </div>
                ) : null}
              </PopoverContent>
            </Popover>
          </div>
        ) : null}
      </div>

      {/* Single bottom hairline divider / progress track */}
      {activeScope ? (
        <div
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="记忆梳理进度"
          className={`w-full overflow-hidden bg-border transition-[height] duration-200 ${pct > 0 || isRunning ? 'h-0.5' : 'h-px'}`}
        >
          <div
            className="h-full bg-primary transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>
      ) : (
        <div className="h-px w-full bg-border" />
      )}

      {activeScope?.errorMessage ? (
        <p className="text-xs text-destructive">{activeScope.errorMessage}</p>
      ) : null}

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>增量切分参数与记忆库维护</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <SelectField
              label="未梳理消息切分策略"
              value={windowStrategy}
              options={[
                { value: 'silence_gap', label: '静默时间间隔 + 最大批长保护' },
                { value: 'count', label: '固定条数窗口' },
              ]}
              onChange={setWindowStrategy}
            />
            <TextField
              label="单批最大消息条数（5 ~ 200）"
              value={windowSize}
              onChange={setWindowSize}
            />
            {windowStrategy === 'silence_gap' ? (
              <TextField
                label="静默切分间隔（分钟）"
                value={silenceMinutes}
                onChange={setSilenceMinutes}
              />
            ) : null}

            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs space-y-2">
              <div className="font-medium text-destructive">清空已梳理产物并保留真实消息</div>
              <p className="text-muted-foreground">
                清空当前会话的情景、实体图谱、画像/黑话与向量索引（不会删除采集到的真实群聊原始消息），便于使用新 Prompt 或新模型重新构建。
              </p>
              {!confirmReset ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || isRunning}
                  onClick={() => setConfirmReset(true)}
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" /> 重建本群记忆库
                </Button>
              ) : (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={busy || isRunning}
                    onClick={() => {
                      setSettingsOpen(false);
                      void onReset();
                    }}
                  >
                    确认清空并重置
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmReset(false)}>
                    取消
                  </Button>
                </div>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSettingsOpen(false)}>
              完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </header>
  );
}
