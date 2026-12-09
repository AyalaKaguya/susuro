'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import type {
  AgentScopeRuntimeSnapshot,
  AgentSessionActionResponse,
  AgentSessionHistoryResponse,
  AgentSessionRecord,
  AgentTraceEvent,
  AgentWorkbenchOverviewResponse,
  PromptAgentSessionResponse,
} from '@susuro/contracts';
import {
  Columns2,
  GitFork,
  MessageSquarePlus,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { apiFetch, getStoredToken } from '@/lib/api';
import { getConnectionSnapshot, resolveApiUrl, useConnectionState } from '@/lib/connection';
import { useLiveSync } from '@/lib/use-live-sync';
import { AcpTimelineRenderer } from './AcpTimelineRenderer';
import { AgentContextInspector } from './AgentContextInspector';
import { AgentScopeSidebar } from './AgentScopeSidebar';

const MAX_CLIENT_EVENTS = 800;

function mergeTraceEvents(
  prev: readonly AgentTraceEvent[],
  incoming: readonly AgentTraceEvent[],
): AgentTraceEvent[] {
  const bySeq = new Map<number, AgentTraceEvent>();
  for (const ev of prev) bySeq.set(ev.seq, ev);
  for (const ev of incoming) bySeq.set(ev.seq, ev);
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return sorted.length > MAX_CLIENT_EVENTS ? sorted.slice(-MAX_CLIENT_EVENTS) : sorted;
}

export function AgentWorkbenchClient() {
  const searchParams = useSearchParams();
  const initialScopeParam = searchParams.get('scopeId') ?? '';
  const { authStatus, version } = useConnectionState();

  const [overview, setOverview] = useState<AgentWorkbenchOverviewResponse | null>(null);
  const [selectedScopeId, setSelectedScopeId] = useState(initialScopeParam);
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [history, setHistory] = useState<AgentSessionHistoryResponse | null>(null);
  const [streamEvents, setStreamEvents] = useState<AgentTraceEvent[]>([]);
  const [scopeRuntime, setScopeRuntime] = useState<AgentScopeRuntimeSnapshot | null>(null);
  const [parentHistory, setParentHistory] = useState<AgentSessionHistoryResponse | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [scrollToBottomNonce, setScrollToBottomNonce] = useState(0);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  // Composer state for direct / shadow / fork chats
  const [promptText, setPromptText] = useState('');
  const [promptRole, setPromptRole] = useState<'admin' | 'member' | 'stranger'>('member');
  const [sendingPrompt, setSendingPrompt] = useState(false);

  // New chat modal
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newChatMode, setNewChatMode] = useState<'console_direct' | 'console_shadow'>('console_direct');
  const [newChatScopeId, setNewChatScopeId] = useState('');
  const [newChatTitle, setNewChatTitle] = useState('');
  const [newChatRole, setNewChatRole] = useState<'admin' | 'member' | 'stranger'>('member');
  const [newChatMcp, setNewChatMcp] = useState(true);
  const [newChatModel, setNewChatModel] = useState('');
  const [newChatEffort, setNewChatEffort] = useState('');

  // Fork modal
  const [forkOpen, setForkOpen] = useState(false);
  const [forkCursorId, setForkCursorId] = useState<string | undefined>(undefined);
  const [forkReplayMode, setForkReplayMode] = useState<'replay_readonly' | 'virtual'>('replay_readonly');
  const [forkModel, setForkModel] = useState('');
  const [forkEffort, setForkEffort] = useState('');
  const [forkPrompt, setForkPrompt] = useState('');

  const selectedScopeRef = useRef(selectedScopeId);
  selectedScopeRef.current = selectedScopeId;
  const selectedSessionRef = useRef(selectedSessionId);
  selectedSessionRef.current = selectedSessionId;
  const scopeRefreshTimerRef = useRef<number | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const data = await apiFetch<AgentWorkbenchOverviewResponse>('/api/agent/overview', { reuseRecent: true });
      if (getConnectionSnapshot().version !== version) return;
      setOverview(data);
      setErrorMsg(null);
      setSelectedScopeId(cur => {
        if (cur && (data.scopes.some(s => s.scopeId === cur) || cur.startsWith('console:'))) {
          return cur;
        }
        if (initialScopeParam && data.scopes.some(s => s.scopeId === initialScopeParam)) {
          return initialScopeParam;
        }
        return data.scopes[0]?.scopeId ?? '';
      });
    } catch (err) {
      if (getConnectionSnapshot().version === version) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  }, [initialScopeParam, version]);

  const loadScopeSessionsAndRuntime = useCallback(async (scopeId: string, includeAcp = false) => {
    if (!scopeId) {
      setSessions([]);
      setScopeRuntime(null);
      return;
    }
    try {
      const [sessList, runtimeSnap] = await Promise.all([
        apiFetch<AgentSessionRecord[]>(
          `/api/agent/sessions?scopeId=${encodeURIComponent(scopeId)}&includeAcp=${includeAcp ? '1' : '0'}`,
          { reuseRecent: !includeAcp },
        ),
        apiFetch<AgentScopeRuntimeSnapshot>(
          `/api/agent/scopes/${encodeURIComponent(scopeId)}/runtime`,
          { reuseRecent: true },
        ),
      ]);
      if (selectedScopeRef.current !== scopeId || getConnectionSnapshot().version !== version) return;
      setSessions(sessList);
      setScopeRuntime(runtimeSnap);
      setSelectedSessionId(cur => {
        if (cur && sessList.some(s => s.sessionId === cur)) return cur;
        if (runtimeSnap.primarySessionId && sessList.some(s => s.sessionId === runtimeSnap.primarySessionId)) {
          return runtimeSnap.primarySessionId;
        }
        return sessList[0]?.sessionId ?? '';
      });
    } catch (err) {
      if (selectedScopeRef.current === scopeId) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  }, [version]);

  const loadSessionHistory = useCallback(async (sessionId: string) => {
    setParentHistory(null);
    setCompareOpen(false);
    setHistory(null);
    setStreamEvents([]);
    if (!sessionId) {
      return;
    }
    setErrorMsg(null);
    try {
      const data = await apiFetch<AgentSessionHistoryResponse>(
        `/api/agent/sessions/${encodeURIComponent(sessionId)}/history`,
        { timeoutMs: 25_000 },
      );
      if (selectedSessionRef.current !== sessionId || getConnectionSnapshot().version !== version) return;
      setHistory(data);
      setStreamEvents(prev => mergeTraceEvents(
        data.events,
        prev.filter(ev => ev.sessionId === sessionId),
      ));
      setErrorMsg(null);
      if (data.session.role === 'admin' || data.session.role === 'member' || data.session.role === 'stranger') {
        setPromptRole(data.session.role);
      }
    } catch (err) {
      if (selectedSessionRef.current === sessionId) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    }
  }, [version]);

  useLiveSync(loadOverview, {
    enabled: true,
    eventTypes: ['agent', 'inbound', 'outbound', 'runtime', 'connection'],
    intervalMs: 15_000,
  });

  const refreshSelectedScope = useCallback(async () => {
    await loadScopeSessionsAndRuntime(selectedScopeId, false);
  }, [loadScopeSessionsAndRuntime, selectedScopeId]);

  useLiveSync(refreshSelectedScope, {
    enabled: Boolean(selectedScopeId),
    key: `agent-scope:${selectedScopeId}`,
    scopeId: selectedScopeId || undefined,
    eventTypes: ['agent', 'inbound', 'outbound', 'runtime'],
    intervalMs: 12_000,
  });

  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    void loadScopeSessionsAndRuntime(selectedScopeId, false);
  }, [authStatus, selectedScopeId, loadScopeSessionsAndRuntime]);

  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    void loadSessionHistory(selectedSessionId);
  }, [authStatus, selectedSessionId, loadSessionHistory]);

  // Dedicated high-frequency SSE trace subscription
  useEffect(() => {
    if (typeof EventSource === 'undefined' || authStatus !== 'authenticated') return;
    if (!selectedSessionId && !selectedScopeId) return;

    const params = new URLSearchParams();
    if (selectedSessionId) {
      params.set('sessionId', selectedSessionId);
    } else if (selectedScopeId) {
      params.set('scopeId', selectedScopeId);
    }
    const token = getStoredToken();
    if (token) {
      params.set('token', token);
    }
    const url = resolveApiUrl(`/api/agent/stream?${params.toString()}`);
    const es = new EventSource(url);

    es.addEventListener('trace', ev => {
      let parsed: AgentTraceEvent;
      try {
        parsed = JSON.parse((ev as MessageEvent).data) as AgentTraceEvent;
      } catch {
        return;
      }
      if (selectedSessionId && parsed.sessionId !== selectedSessionId) {
        return;
      }
      if (selectedSessionRef.current && parsed.sessionId !== selectedSessionRef.current) {
        return;
      }
      setStreamEvents(prev => mergeTraceEvents(prev, [parsed]));
      if (parsed.kind === 'prompt_started' || parsed.kind === 'prompt_finished' || parsed.kind === 'session_lifecycle') {
        if (scopeRefreshTimerRef.current !== null) {
          window.clearTimeout(scopeRefreshTimerRef.current);
        }
        scopeRefreshTimerRef.current = window.setTimeout(() => {
          scopeRefreshTimerRef.current = null;
          void loadScopeSessionsAndRuntime(selectedScopeRef.current, false);
        }, 400);
      }
    });

    return () => {
      if (scopeRefreshTimerRef.current !== null) {
        window.clearTimeout(scopeRefreshTimerRef.current);
        scopeRefreshTimerRef.current = null;
      }
      es.close();
    };
  }, [authStatus, selectedSessionId, selectedScopeId, version, loadScopeSessionsAndRuntime]);

  // Load parent session history when compare mode is toggled
  useEffect(() => {
    const parentId = history?.session.parentSessionId;
    if (!compareOpen || !parentId) {
      setParentHistory(null);
      return;
    }
    let cancelled = false;
    void apiFetch<AgentSessionHistoryResponse>(
      `/api/agent/sessions/${encodeURIComponent(parentId)}/history`,
      { timeoutMs: 25_000 },
    )
      .then(data => {
        if (!cancelled) setParentHistory(data);
      })
      .catch(() => {
        if (!cancelled) setParentHistory(null);
      });
    return () => {
      cancelled = true;
    };
  }, [compareOpen, history?.session.parentSessionId]);

  const activeSession = useMemo(
    () => sessions.find(s => s.sessionId === selectedSessionId) ?? history?.session ?? null,
    [sessions, selectedSessionId, history],
  );

  const isVirtualChatSession = Boolean(
    activeSession &&
    (activeSession.kind === 'console_direct' ||
      activeSession.kind === 'console_shadow' ||
      activeSession.kind === 'replay_fork'),
  );

  const modelOption = history?.configOptions.find(opt => opt.id === 'model');
  const effortOption = history?.configOptions.find(opt => opt.id === 'reasoning_effort');

  const handleRefreshDiscovery = async () => {
    setDiscovering(true);
    try {
      await loadOverview();
      await loadScopeSessionsAndRuntime(selectedScopeId, true);
    } finally {
      setDiscovering(false);
    }
  };

  const openNewChatModal = (mode: 'console_direct' | 'console_shadow', targetScope?: string) => {
    setNewChatMode(mode);
    setNewChatScopeId(targetScope ?? (selectedScopeId && !selectedScopeId.startsWith('console:') ? selectedScopeId : overview?.scopes[0]?.scopeId ?? ''));
    setNewChatTitle('');
    setNewChatRole('member');
    setNewChatMcp(true);
    setNewChatModel(overview?.acp.activeModel ?? '');
    setNewChatEffort(overview?.acp.activeReasoningEffort ?? '');
    setNewChatOpen(true);
  };

  const handleCreateSession = async () => {
    setBusyAction(true);
    try {
      const res = await apiFetch<AgentSessionActionResponse>('/api/agent/sessions', {
        method: 'POST',
        body: JSON.stringify({
          mode: newChatMode,
          ...(newChatMode === 'console_shadow' ? { targetScopeId: newChatScopeId } : {}),
          ...(newChatTitle.trim() ? { title: newChatTitle.trim() } : {}),
          role: newChatRole,
          attachChatMcp: newChatMcp,
          ...(newChatModel.trim() ? { model: newChatModel.trim() } : {}),
          ...(newChatEffort.trim() ? { reasoningEffort: newChatEffort.trim() } : {}),
        }),
      });
      setNewChatOpen(false);
      setHistory(null);
      setStreamEvents([]);
      await loadOverview();
      setSelectedScopeId(res.session.scopeId);
      setSelectedSessionId(res.session.sessionId);
      await loadScopeSessionsAndRuntime(res.session.scopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const openForkModal = (cursorId?: string) => {
    setForkCursorId(cursorId);
    setForkReplayMode('replay_readonly');
    setForkModel(activeSession?.model ?? '');
    setForkEffort(activeSession?.reasoningEffort ?? '');
    setForkPrompt('');
    setForkOpen(true);
  };

  const handleForkSession = async () => {
    if (!activeSession) return;
    setBusyAction(true);
    try {
      const res = await apiFetch<AgentSessionActionResponse>(
        `/api/agent/sessions/${encodeURIComponent(activeSession.sessionId)}/fork`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(forkCursorId ? { cursorId: forkCursorId } : {}),
            replayMode: forkReplayMode,
            ...(forkModel.trim() ? { model: forkModel.trim() } : {}),
            ...(forkEffort.trim() ? { reasoningEffort: forkEffort.trim() } : {}),
            ...(forkPrompt.trim() ? { prompt: forkPrompt.trim() } : {}),
          }),
        },
      );
      setForkOpen(false);
      setHistory(null);
      setStreamEvents([]);
      await loadOverview();
      setSelectedScopeId(res.session.scopeId);
      setSelectedSessionId(res.session.sessionId);
      await loadScopeSessionsAndRuntime(res.session.scopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleSendPrompt = async () => {
    if (!activeSession || !promptText.trim() || sendingPrompt) return;
    const text = promptText.trim();
    setPromptText('');
    setSendingPrompt(true);
    setScrollToBottomNonce(n => n + 1);
    try {
      await apiFetch<PromptAgentSessionResponse>(
        `/api/agent/sessions/${encodeURIComponent(activeSession.sessionId)}/prompt`,
        {
          method: 'POST',
          body: JSON.stringify({
            text,
            role: promptRole,
            async: true,
          }),
        },
      );
      setErrorMsg(null);
    } catch (err) {
      setPromptText(text);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingPrompt(false);
    }
  };

  const handleUpdateConfig = async (patch: { model?: string; reasoningEffort?: string }) => {
    if (!activeSession) return;
    setBusyAction(true);
    try {
      const res = await apiFetch<AgentSessionActionResponse>(
        `/api/agent/sessions/${encodeURIComponent(activeSession.sessionId)}/config`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      setHistory(prev => prev ? { ...prev, session: res.session, configOptions: res.configOptions ?? prev.configOptions } : prev);
      await loadScopeSessionsAndRuntime(selectedScopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCancelSession = async () => {
    if (!activeSession) return;
    setBusyAction(true);
    try {
      await apiFetch(`/api/agent/sessions/${encodeURIComponent(activeSession.sessionId)}/cancel`, { method: 'POST' });
      await loadScopeSessionsAndRuntime(selectedScopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCloseSession = async () => {
    if (!activeSession) return;
    setBusyAction(true);
    try {
      await apiFetch(`/api/agent/sessions/${encodeURIComponent(activeSession.sessionId)}/close`, { method: 'POST' });
      await loadScopeSessionsAndRuntime(selectedScopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCancelScopeTurn = async () => {
    if (!selectedScopeId) return;
    setBusyAction(true);
    try {
      await apiFetch(`/api/agent/scopes/${encodeURIComponent(selectedScopeId)}/cancel`, { method: 'POST' });
      await loadScopeSessionsAndRuntime(selectedScopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleResetScopePrimary = async () => {
    if (!selectedScopeId) return;
    setBusyAction(true);
    try {
      await apiFetch(`/api/agent/scopes/${encodeURIComponent(selectedScopeId)}/reset`, { method: 'POST' });
      await loadOverview();
      await loadScopeSessionsAndRuntime(selectedScopeId, false);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const userRefLabels = history?.userRefLabels ?? scopeRuntime?.userRefLabels ?? {};
  const canFork = Boolean(activeSession && overview?.acp.capabilities.forkSession);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 @5xl/main:h-full">
      {errorMsg ? (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription className="flex items-center justify-between gap-2">
            <span>{errorMsg}</span>
            <Button type="button" size="icon-xs" variant="ghost" onClick={() => setErrorMsg(null)}>
              <X className="size-3.5" />
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 @5xl/main:grid-cols-12">
        <AgentScopeSidebar
          overview={overview}
          selectedScopeId={selectedScopeId}
          selectedSessionId={selectedSessionId}
          sessions={sessions}
          discovering={discovering}
          onSelectScope={scopeId => {
            if (scopeId !== selectedScopeId) {
              setHistory(null);
              setStreamEvents([]);
              setParentHistory(null);
              setCompareOpen(false);
            }
            setSelectedScopeId(scopeId);
            setSelectedSessionId('');
          }}
          onSelectSession={sess => {
            if (sess.sessionId !== selectedSessionId) {
              setHistory(null);
              setStreamEvents([]);
              setParentHistory(null);
              setCompareOpen(false);
            }
            setSelectedSessionId(sess.sessionId);
          }}
          onNewDirectChat={() => openNewChatModal('console_direct')}
          onRefreshDiscovery={() => void handleRefreshDiscovery()}
        />

        <Card className="flex min-h-[480px] max-h-[75vh] flex-col @5xl/main:col-span-6 @5xl/main:h-full @5xl/main:max-h-none">
          <CardHeader className="shrink-0 space-y-2 border-b border-border/70 pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Sparkles className="size-4 text-primary" />
                  <span className="truncate">
                    {activeSession
                      ? activeSession.title || `会话 ${activeSession.sessionId.slice(0, 12)}`
                      : '实时工具链与回放'}
                  </span>
                </CardTitle>
                {activeSession ? (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Badge variant="outline">{activeSession.kind}</Badge>
                    <Badge variant={activeSession.virtualMode === 'live' ? 'secondary' : 'outline'}>
                      {activeSession.virtualMode}
                    </Badge>
                    {history?.source ? <Badge variant="outline">source: {history.source}</Badge> : null}
                    <span className="font-mono">{activeSession.sessionId.slice(0, 16)}</span>
                  </div>
                ) : null}
              </div>

              {activeSession ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeSession.parentSessionId ? (
                    <Button
                      type="button"
                      size="xs"
                      variant={compareOpen ? 'secondary' : 'outline'}
                      onClick={() => setCompareOpen(v => !v)}
                    >
                      <Columns2 className="size-3.5" />
                      {compareOpen ? '关闭对比' : '对比原会话'}
                    </Button>
                  ) : null}
                  {canFork ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busyAction}
                      onClick={() => openForkModal()}
                    >
                      <GitFork className="size-3.5" />
                      Fork 重放
                    </Button>
                  ) : null}
                  {activeSession.busy ? (
                    <Button type="button" size="xs" variant="destructive" onClick={() => void handleCancelSession()}>
                      <Square className="size-3" /> 中止
                    </Button>
                  ) : activeSession.live && isVirtualChatSession ? (
                    <Button type="button" size="xs" variant="ghost" disabled={busyAction} onClick={() => void handleCloseSession()}>
                      关闭
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>

            {isVirtualChatSession && activeSession?.live && (modelOption?.options?.length || effortOption?.options?.length) ? (
              <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                {modelOption?.options?.length ? (
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">模型</span>
                    <Select
                      value={modelOption.currentValue ?? ''}
                      onValueChange={val => {
                        if (val) void handleUpdateConfig({ model: val });
                      }}
                    >
                      <SelectTrigger size="sm" className="h-7 min-w-36">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {modelOption.options.map(opt => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.name ?? opt.value}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
                {effortOption?.options?.length ? (
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">思考力度</span>
                    <Select
                      value={effortOption.currentValue ?? ''}
                      onValueChange={val => {
                        if (val) void handleUpdateConfig({ reasoningEffort: val });
                      }}
                    >
                      <SelectTrigger size="sm" className="h-7 min-w-28">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {effortOption.options.map(opt => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.name ?? opt.value}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
              </div>
            ) : null}
          </CardHeader>

          <CardContent className="flex min-h-0 flex-1 flex-col p-0">
            <div className={`grid min-h-0 flex-1 ${compareOpen && parentHistory ? 'grid-cols-1 divide-y @4xl/main:grid-cols-2 @4xl/main:divide-x @4xl/main:divide-y-0' : 'grid-cols-1'}`}>
              {compareOpen && parentHistory ? (
                <div className="flex min-h-0 flex-col">
                  <div className="shrink-0 border-b border-border/60 bg-muted/30 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                    原会话 ({parentHistory.session.sessionId.slice(0, 12)})
                  </div>
                  <AcpTimelineRenderer
                    sessionKey={parentHistory.session.sessionId}
                    events={parentHistory.events}
                    userRefLabels={parentHistory.userRefLabels}
                    compact
                  />
                </div>
              ) : null}

              <div className="flex min-h-0 flex-col">
                {compareOpen && parentHistory ? (
                  <div className="shrink-0 border-b border-border/60 bg-primary/5 px-3 py-1.5 text-xs font-medium text-primary">
                    当前 Fork 分叉 ({activeSession?.sessionId.slice(0, 12)})
                  </div>
                ) : null}
                <AcpTimelineRenderer
                  sessionKey={selectedSessionId}
                  scrollToBottomNonce={scrollToBottomNonce}
                  events={streamEvents}
                  userRefLabels={userRefLabels}
                  canFork={canFork}
                  onForkAtCursor={cursorId => openForkModal(cursorId)}
                />
              </div>
            </div>

            {activeSession ? (
              isVirtualChatSession ? (
                <div className="shrink-0 border-t border-border/70 bg-muted/20 p-3">
                  <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground">测试角色</span>
                      <Select
                        value={promptRole}
                        onValueChange={val => setPromptRole((val as 'admin' | 'member' | 'stranger') ?? 'member')}
                      >
                        <SelectTrigger size="sm" className="h-7">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="member">member (群友)</SelectItem>
                          <SelectItem value="admin">admin (管理员)</SelectItem>
                          <SelectItem value="stranger">stranger (陌生人)</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      {activeSession.virtualMode === 'replay_readonly'
                        ? '只读沙箱：出站与写操作已虚拟隔离'
                        : '虚拟直聊：QQ 外发仅渲染到控制台'}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <Textarea
                      value={promptText}
                      onChange={e => setPromptText(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          void handleSendPrompt();
                        }
                      }}
                      placeholder="直接与 Agent 对话，或测试上下文追问… (Ctrl/Cmd + Enter 发送)"
                      rows={2}
                      className="min-h-[60px] flex-1 resize-none text-xs"
                    />
                    <Button
                      type="button"
                      disabled={sendingPrompt || activeSession.busy || !promptText.trim()}
                      onClick={() => void handleSendPrompt()}
                      className="self-end"
                    >
                      <Send className="size-3.5" />
                      发送
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
                  <span>
                    实时 QQ 会话处于只读旁观模式，控制台无法直接注入群会话上下文。
                  </span>
                  <div className="flex gap-1.5">
                    {canFork ? (
                      <Button type="button" size="xs" variant="secondary" onClick={() => openForkModal()}>
                        <GitFork className="size-3.5" /> Fork 分叉介入重放
                      </Button>
                    ) : null}
                    {selectedScopeId && !selectedScopeId.startsWith('console:') ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => openNewChatModal('console_shadow', selectedScopeId)}
                      >
                        <MessageSquarePlus className="size-3.5" /> 新建影子直聊
                      </Button>
                    ) : null}
                  </div>
                </div>
              )
            ) : null}
          </CardContent>
        </Card>

        <AgentContextInspector
          runtime={scopeRuntime}
          busyAction={busyAction}
          onCancelTurn={() => void handleCancelScopeTurn()}
          onResetPrimary={() => void handleResetScopePrimary()}
          onStartShadowChat={() => openNewChatModal('console_shadow', selectedScopeId)}
        />
      </div>

      {/* New Direct / Shadow Chat Dialog */}
      <Dialog open={newChatOpen} onOpenChange={setNewChatOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>新建非嵌入控制台对话</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="space-y-1.5">
              <Label>会话模式</Label>
              <Select
                value={newChatMode}
                onValueChange={val => setNewChatMode((val as 'console_direct' | 'console_shadow') ?? 'console_direct')}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="console_direct">独立直聊（隔离工作区，不关联 QQ 群）</SelectItem>
                  <SelectItem value="console_shadow">群影子直聊（挂载目标群记忆/上下文，虚拟出站）</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {newChatMode === 'console_shadow' ? (
              <div className="space-y-1.5">
                <Label>目标群 / 私聊作用域</Label>
                <Select value={newChatScopeId} onValueChange={val => setNewChatScopeId(val ?? '')}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(overview?.scopes ?? [])
                      .filter(s => s.scopeType !== 'console')
                      .map(s => (
                        <SelectItem key={s.scopeId} value={s.scopeId}>
                          {s.scopeLabel}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>角色权限</Label>
                <Select
                  value={newChatRole}
                  onValueChange={val => setNewChatRole((val as 'admin' | 'member' | 'stranger') ?? 'member')}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="member">member (群友)</SelectItem>
                    <SelectItem value="admin">admin (管理员)</SelectItem>
                    <SelectItem value="stranger">stranger (陌生人)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>思考力度（可选）</Label>
                <Select value={newChatEffort || '__default__'} onValueChange={val => setNewChatEffort(val === '__default__' ? '' : (val ?? ''))}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">跟随默认</SelectItem>
                    <SelectItem value="low">low</SelectItem>
                    <SelectItem value="medium">medium</SelectItem>
                    <SelectItem value="high">high</SelectItem>
                    <SelectItem value="xhigh">xhigh</SelectItem>
                    <SelectItem value="ultra">ultra</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>标题（可选）</Label>
                <Input
                  value={newChatTitle}
                  onChange={e => setNewChatTitle(e.target.value)}
                  placeholder="例如：记忆召回测试"
                />
              </div>
              <div className="space-y-1.5">
                <Label>覆盖模型（可选）</Label>
                <Input
                  value={newChatModel}
                  onChange={e => setNewChatModel(e.target.value)}
                  placeholder="留空则用默认模型"
                />
              </div>
            </div>

            {newChatMode === 'console_direct' ? (
              <label className="flex cursor-pointer items-center justify-between rounded-lg border border-border p-2.5">
                <span>挂载虚拟 susuro_chat MCP 工具</span>
                <Switch checked={newChatMcp} onCheckedChange={setNewChatMcp} />
              </label>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setNewChatOpen(false)}>取消</Button>
            <Button
              type="button"
              disabled={busyAction || (newChatMode === 'console_shadow' && !newChatScopeId)}
              onClick={() => void handleCreateSession()}
            >
              创建并进入会话
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Fork / What-If Replay Dialog */}
      <Dialog open={forkOpen} onOpenChange={setForkOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>ACP 原生 Fork 重放（What-If）</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="rounded-md border border-border/70 bg-muted/30 p-2.5 text-muted-foreground">
              源会话：<span className="font-mono text-foreground">{activeSession?.sessionId}</span>
              {forkCursorId ? (
                <div>分叉游标：<span className="font-mono text-foreground">{forkCursorId}</span></div>
              ) : (
                <div>分叉点：完整会话末尾</div>
              )}
            </div>

            <div className="space-y-1.5">
              <Label>重放隔离模式</Label>
              <Select
                value={forkReplayMode}
                onValueChange={val => setForkReplayMode((val as 'replay_readonly' | 'virtual') ?? 'replay_readonly')}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="replay_readonly">replay_readonly（安全只读：仅允许查记忆/成员资料，禁止外发与写操作）</SelectItem>
                  <SelectItem value="virtual">virtual（允许虚拟外发预览，仍绝不触发真实 QQ 发送）</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>切换模型（可选）</Label>
                <Input
                  value={forkModel}
                  onChange={e => setForkModel(e.target.value)}
                  placeholder="留空沿用源会话"
                />
              </div>
              <div className="space-y-1.5">
                <Label>切换思考力度（可选）</Label>
                <Select value={forkEffort || '__default__'} onValueChange={val => setForkEffort(val === '__default__' ? '' : (val ?? ''))}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">跟随默认</SelectItem>
                    <SelectItem value="low">low</SelectItem>
                    <SelectItem value="medium">medium</SelectItem>
                    <SelectItem value="high">high</SelectItem>
                    <SelectItem value="xhigh">xhigh</SelectItem>
                    <SelectItem value="ultra">ultra</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label>Fork 后立即发送追问（可选）</Label>
              <Textarea
                value={forkPrompt}
                onChange={e => setForkPrompt(e.target.value)}
                rows={3}
                placeholder="例如：如果刚才换种思路回答，你会怎么组织回复？留空则仅创建分叉会话。"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setForkOpen(false)}>取消</Button>
            <Button type="button" disabled={busyAction} onClick={() => void handleForkSession()}>
              <GitFork className="size-3.5" /> 执行 Fork
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
