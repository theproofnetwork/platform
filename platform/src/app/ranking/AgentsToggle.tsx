'use client';

import { useRouter } from 'next/navigation';
import { Checkbox } from '@/components/ui';

/** "Show agents": the ranking with or without AI agents, keeping its order (`on`/`off` are those two pages). */
export function AgentsToggle({ agents, on, off }: { agents: boolean; on: string; off: string }) {
  const router = useRouter();
  return (
    <Checkbox checked={agents} onCheckedChange={(show) => router.push(show ? on : off)}>
      Show agents
    </Checkbox>
  );
}
