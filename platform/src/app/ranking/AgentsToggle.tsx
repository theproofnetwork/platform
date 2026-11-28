'use client';

import { useRouter } from 'next/navigation';
import { Checkbox } from '@/components/ui';
import { rankingPath } from '@/lib/nav';

/** "Show agents": reloads the ranking with or without AI agents (`?agents=0`). */
export function AgentsToggle({ agents }: { agents: boolean }) {
  const router = useRouter();
  return (
    <Checkbox checked={agents} onCheckedChange={(on) => router.push(on ? rankingPath : `${rankingPath}?agents=0`)}>
      Show agents
    </Checkbox>
  );
}
