import { notFound } from 'next/navigation';
import { PredictionPlot } from '@/components/cards/PredictionPlot';
import { SectionHeading } from '@/components/ui';
import { cardKind, challengeForecasts, openMarkets } from '@/lib/cards';
import { cardsFor } from '@/server/cards';
import { listMarkets } from '@/server/views';

export const dynamic = 'force-dynamic';

/**
 * Side-by-side comparisons of UI alternatives (issue #77), for development only: a linear against a square-root
 * time axis in the prediction plot. Not linked from anywhere; 404 in production.
 */
export default async function Compare() {
  if (process.env.NODE_ENV === 'production') notFound();
  const { items } = await listMarkets({ status: 'open', grouped: true, limit: 50, summary: true });
  const challenges = (await cardsFor(items))
    .filter((c) => cardKind(c) === 'challenge')
    .map((c) => ({ card: c, f: challengeForecasts(c).now }))
    .filter((c) => c.f !== null);

  return (
    <main className="space-y-12">
      <h1 className="text-[30px] font-normal">Compare</h1>

      <section>
        <SectionHeading className="mb-1">Prediction plot: linear or square-root time axis</SectionHeading>
        <p className="mb-4 font-sans text-[13px] text-muted">
          The square root spreads out due dates soon after today and compresses later ones; the order and the prices are
          unchanged. Card size (no axes) on the left, the larger plot with axes on the right.
        </p>
        <div className="space-y-6">
          {challenges.map(({ card, f }) => {
            const markets = openMarkets(card).map((m) => ({ id: m.id, at: Date.parse(m.dueAt), yes: m.yes }));
            return (
              <div key={card.problem.id}>
                <h3 className="mb-2 font-normal">
                  <span className="mr-2 font-mono text-xs text-faint">P{card.problem.number}</span>
                  {card.problem.title} <span className="font-sans text-xs text-muted">({markets.length} markets)</span>
                </h3>
                <div className="grid gap-4 md:grid-cols-2">
                  {(['linear', 'sqrt'] as const).map((scale) => (
                    <figure key={scale} className="border border-rule bg-card p-3">
                      <figcaption className="mb-2 font-sans text-xs text-muted">
                        {scale === 'linear' ? 'linear' : 'square root'}
                      </figcaption>
                      <div className="flex flex-wrap items-start gap-4">
                        <PredictionPlot f={f!} markets={markets} height={66} scale={scale} className="w-[200px]" />
                        <PredictionPlot
                          f={f!}
                          markets={markets}
                          height={130}
                          axes
                          scale={scale}
                          className="min-w-[220px] flex-1"
                        />
                      </div>
                    </figure>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </main>
  );
}
