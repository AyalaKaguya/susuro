'use client';

import { useCallback, useEffect, useState } from 'react';
import type { OverviewResponse } from '@susuro/contracts';
import { AppSidebar } from '@/components/app-sidebar';
import { ConnectionDialog } from '@/components/ConnectionDialog';
import { SiteHeader } from '@/components/site-header';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { apiFetch } from '@/lib/api';
import { setCachedApiData } from '@/lib/api-cache';
import {
  findMatchingRecord,
  getDefaultServerUrl,
  initConnectionStore,
  setActiveConnection,
  setAuthStatus,
  useConnectionState,
  verifyConnection,
} from '@/lib/connection';
import { useLiveSync } from '@/lib/use-live-sync';
import { useCachedApiState } from '@/lib/use-cached-api-state';

export function AppShell({ children }: { children: React.ReactNode }) {
  const { authStatus } = useConnectionState();
  const [manualDialogOpen, setManualDialogOpen] = useState(false);
  const [overview] = useCachedApiState<OverviewResponse>('/api/overview');
  const onebot = overview?.onebot;
  const [onebotBusy, setOnebotBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const stored = initConnectionStore();

    const url = new URL(window.location.href);
    const paramToken = url.searchParams.get('token')?.trim() ?? '';
    const paramServer = url.searchParams.get('server')?.trim() ?? '';

    if (paramToken || paramServer) {
      url.searchParams.delete('token');
      url.searchParams.delete('server');
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    }

    const candidateServer = paramServer || stored.serverUrl || getDefaultServerUrl();
    const matched = findMatchingRecord(candidateServer, stored.records);
    const candidateToken = paramToken || stored.token || matched?.token || '';

    void (async () => {
      const res = await verifyConnection(candidateServer, candidateToken);
      if (cancelled) return;
      if (res.ok) {
        setActiveConnection(res.serverUrl, res.token, {
          authRequired: res.authRequired,
          saveRecord: Boolean(res.token || res.serverUrl),
        });
        setCachedApiData('/api/overview', res.overview);
      } else {
        setAuthStatus('unauthenticated', res.authRequired);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const syncHeader = useCallback(async () => {
    try {
      await apiFetch<OverviewResponse>('/api/overview', { reuseRecent: true });
    } catch {
      // Handled by connection auth state
    }
  }, []);

  useLiveSync(syncHeader, { eventTypes: ['connection', 'config'], intervalMs: 15_000 });

  const handleToggleOneBot = async () => {
    if (!onebot) return;
    setOnebotBusy(true);
    try {
      await apiFetch(
        onebot.started ? '/api/runtime/onebot/disconnect' : '/api/runtime/onebot/connect',
        { method: 'POST' },
      );
      await syncHeader();
    } catch {
      // Handled by apiFetch / auth check
    } finally {
      setOnebotBusy(false);
    }
  };

  return (
    <TooltipProvider>
      <SidebarProvider
        className="h-dvh max-h-dvh overflow-hidden"
        style={
          {
            '--sidebar-width': 'calc(var(--spacing) * 64)',
            '--header-height': 'calc(var(--spacing) * 12)',
          } as React.CSSProperties
        }
      >
        <AppSidebar variant="inset" />
        <SidebarInset className="min-h-0 overflow-hidden md:peer-data-[variant=inset]:border md:peer-data-[variant=inset]:border-border">
          <SiteHeader
            onebotState={onebot?.state}
            onebotStarted={onebot?.started}
            onebotConnected={onebot?.connected}
            onebotBusy={onebotBusy}
            onToggleOneBot={() => void handleToggleOneBot()}
            onOpenConnectionDialog={() => setManualDialogOpen(true)}
          />
          <div className="@container/main flex min-h-0 flex-1 flex-col overflow-y-auto p-4 lg:p-6">
            {children}
          </div>
        </SidebarInset>
      </SidebarProvider>

      <ConnectionDialog
        open={authStatus === 'unauthenticated' || manualDialogOpen}
        required={authStatus !== 'authenticated'}
        onClose={() => setManualDialogOpen(false)}
      />
    </TooltipProvider>
  );
}
