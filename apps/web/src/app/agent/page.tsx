import { Suspense } from 'react';
import { AgentWorkbenchClient } from '@/components/agent/AgentWorkbenchClient';
import { Skeleton } from '@/components/ui/skeleton';

export default function AgentPage() {
  return (
    <Suspense
      fallback={
        <div className="grid flex-1 grid-cols-1 gap-4 @5xl/main:grid-cols-12">
          <Skeleton className="h-96 @5xl/main:col-span-3" />
          <Skeleton className="h-96 @5xl/main:col-span-6" />
          <Skeleton className="h-96 @5xl/main:col-span-3" />
        </div>
      }
    >
      <AgentWorkbenchClient />
    </Suspense>
  );
}
