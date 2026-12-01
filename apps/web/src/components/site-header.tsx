'use client';

import { usePathname } from 'next/navigation';
import { KeyRound } from 'lucide-react';
import { CONSOLE_NAV_ITEMS, isConsoleRouteActive } from '@/components/app-sidebar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export function SiteHeader({
  onebotState,
  onebotStarted,
  onebotConnected,
  onebotBusy,
  onToggleOneBot,
  onOpenConnectionDialog,
}: {
  readonly onebotState?: string;
  readonly onebotStarted?: boolean;
  readonly onebotConnected?: boolean;
  readonly onebotBusy: boolean;
  readonly onToggleOneBot: () => void;
  readonly onOpenConnectionDialog: () => void;
}) {
  const pathname = usePathname();
  const title = CONSOLE_NAV_ITEMS.find(item => isConsoleRouteActive(pathname, item.href))?.label ?? 'Susuro';

  return (
    <header className="flex h-(--header-height) shrink-0 items-center gap-2 border-b transition-[width,height] ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-(--header-height)">
      <div className="flex w-full items-center gap-1 px-4 lg:gap-2 lg:px-6">
        <SidebarTrigger className="-ml-1" />
        <Separator orientation="vertical" className="mx-2 h-4 data-vertical:self-auto" />
        <h1 className="text-base font-medium">{title}</h1>

        <div className="ml-auto flex items-center gap-2">
          {onebotState ? (
            <Badge className={onebotConnected ? 'status-badge-ok' : 'status-badge-warn'}>
              OneBot: {onebotState}
            </Badge>
          ) : null}
          {onebotStarted !== undefined ? (
            <Button
              type="button"
              size="sm"
              variant={onebotStarted ? 'destructive' : 'default'}
              disabled={onebotBusy}
              onClick={onToggleOneBot}
            >
              {onebotStarted ? '断开 OneBot' : '连接 OneBot'}
            </Button>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="连接设置"
                  className="text-muted-foreground/70 hover:text-foreground"
                  onClick={onOpenConnectionDialog}
                />
              }
            >
              <KeyRound aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>连接设置</TooltipContent>
          </Tooltip>
        </div>
      </div>
    </header>
  );
}
