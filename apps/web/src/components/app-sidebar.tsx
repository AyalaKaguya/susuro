'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity,
  BarChart3,
  Boxes,
  Brain,
  CalendarClock,
  Command,
  Contact,
  Cpu,
  FolderLock,
  KeyRound,
  Radio,
  Globe2,
  ScrollText,
  ShieldAlert,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';

export const CONSOLE_NAV_ITEMS = [
  { href: '/', label: '总览', icon: Activity },
  { href: '/groups', label: '消息源', icon: Radio },
  { href: '/social-media', label: '社交媒体增强', icon: Globe2 },
  { href: '/agent', label: 'Agent', icon: Terminal },
  { href: '/entities', label: '实体', icon: Contact },
  { href: '/permissions', label: '权限', icon: KeyRound },
  { href: '/firewall', label: '防火墙', icon: ShieldAlert },
  { href: '/models', label: '模型', icon: Boxes },
  { href: '/tokens', label: '用量', icon: BarChart3 },
  { href: '/memory', label: '记忆', icon: Brain },
  { href: '/scheduled-tasks', label: '定时任务', icon: CalendarClock },
  { href: '/humanlike', label: '拟人化', icon: Sparkles },
  { href: '/capabilities', label: '功用', icon: Cpu },
  { href: '/sandboxes', label: '沙箱', icon: FolderLock },
  { href: '/audit', label: '审计', icon: ScrollText },
] as const;

export function isConsoleRouteActive(pathname: string, href: string): boolean {
  if (href === '/') return pathname === '/';
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AppSidebar(props: React.ComponentProps<typeof Sidebar>) {
  const pathname = usePathname();

  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              className="data-[slot=sidebar-menu-button]:p-1.5!"
              render={<Link href="/" />}
            >
              <Command className="size-5!" aria-hidden="true" />
              <span className="text-base font-semibold">Susuro</span>
              <Badge variant="outline" className="ml-auto text-[11px]">
                v0.4
              </Badge>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {CONSOLE_NAV_ITEMS.map(item => {
                const Icon = item.icon;
                return (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton
                      isActive={isConsoleRouteActive(pathname, item.href)}
                      tooltip={item.label}
                      render={<Link href={item.href} />}
                    >
                      <Icon aria-hidden="true" />
                      <span>{item.label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  );
}
