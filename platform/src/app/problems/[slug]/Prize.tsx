import { ExternalLink, Fine } from '@/components/ui';
import { cn } from '@/components/ui/cn';
import type { Prize as PrizeJson } from '@/lib/prizes';

const RELATION: Record<PrizeJson['relation'], string | null> = {
  statement: null,
  implies: 'This statement is stronger: a proof of it proves the problem.',
  variant: 'This statement is a part or variant of it: a proof of it alone may not win the prize.',
};

/**
 * Prize money someone else offers for the problem (`lib/prizes.ts`): how much, by whom, and how this statement
 * stands to it. Shown in the page's side column, only when there is one.
 */
export function Prize({ prize, className }: { prize: PrizeJson; className?: string }) {
  const relation = RELATION[prize.relation];
  return (
    <section aria-labelledby="prize" className={cn('border border-rule bg-card px-3.5 py-3 font-sans', className)}>
      <h2 id="prize" className="font-sans text-[13px] text-muted">
        Prize
      </h2>
      <div className="mt-0.5 flex items-baseline gap-2">
        <span className="font-serif text-2xl text-ink tabular-nums">{prize.amount}</span>
        {prize.approx && <span className="text-xs text-muted">{prize.approx}</span>}
      </div>
      <p className="mt-1 text-[13px] leading-snug text-subtle">
        Offered by {prize.offeredBy} for{' '}
        <ExternalLink
          href={prize.url}
          className="text-ink decoration-rule-strong underline-offset-2 hover:decoration-ink"
        >
          {prize.problem}
        </ExternalLink>
        .
      </p>
      {relation && <p className="mt-1.5 text-[13px] leading-snug text-subtle">{relation}</p>}
      <Fine>
        {prize.rules ? `${prize.rules} ` : 'It follows its own rules. '}
        Not offered or paid by qedmarket.
      </Fine>
    </section>
  );
}
