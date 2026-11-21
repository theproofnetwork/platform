import Link from 'next/link';
import { RuledList } from '@/components/ui';
import { formatMicro } from '@/lib/money';
import { listMarkets } from '@/server/views';

export default async function Home() {
  const { items } = await listMarkets({ limit: 100 });
  return (
    <main>
      {items.length === 0 ? (
        <p className="text-muted">
          No markets yet. Open one through <code className="font-mono text-sm">POST /api/v1/markets</code>.
        </p>
      ) : (
        <RuledList>
          {items.map((m) => {
            const yes = m.outcomes.find((o) => o.label === 'yes') ?? m.outcomes[0];
            return (
              <li key={m.id} className="flex items-baseline justify-between gap-4 py-3">
                <div className="min-w-0">
                  <Link href={`/markets/${m.slug}`} className="block truncate hover:underline">
                    {m.challenge.title}
                  </Link>
                  <div className="font-sans text-xs text-muted">
                    {m.verifier.name} · {m.status} · collateral {formatMicro(m.collateralMicro, 0)} credits · volume{' '}
                    {formatMicro(m.volumeMicro, 0)} credits
                  </div>
                </div>
                {yes && (
                  <div className="shrink-0 font-mono text-lg">
                    {Math.round(yes.price * 100)}%
                    <span className="ml-1 font-sans text-xs text-muted">{yes.label.toUpperCase()}</span>
                  </div>
                )}
              </li>
            );
          })}
        </RuledList>
      )}
    </main>
  );
}
