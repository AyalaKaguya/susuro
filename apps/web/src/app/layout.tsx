import type { Metadata, Viewport } from 'next';
import { AppShell } from '@/components/AppShell';
import './globals.css';

export const metadata: Metadata = {
  title: 'Susuro 控制台',
  description: 'Susuro QQ 群聊助理基础设施控制台（OneBot v11 + Codex ACP + 出入站防火墙）',
};

export const viewport: Viewport = {
  colorScheme: 'light dark',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" className="font-sans">
      <body>
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
