import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { yesOf } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Button, Fine, KeyValue, Panel } from '@/components/ui';
import { clock, day, money, pct, shares } from '@/lib/format';
import { findTrade } from '@/server/views';
import { TitleText } from '@/components/TitleText';
import { plainTitle } from '@/lib/title-math';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ id: string }> };

async function find(params: Params['params']) {
  return findTrade((await params).id);
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const trade = await find(params);
  return trade ? { title: `A trade on ${plainTitle(trade.market.title)} · qedmarket` } : {};
}

/**
 * A trade's own page, its permalink (issue #18): the fill and the market it is
 * on, never who made it, since the tape is anonymous. The trades page lists
 * fills a page at a time, so an anchor there would miss older ones.
 * `GET /api/v1/trades/{id}` is the same.
 */
export default async function TradePage({ params }: Params) {
  const trade = await find(params);
  if (!trade) notFound();
  const sell = trade.sharesMicro < 0n;
  const abs = (v: bigint) => (v < 0n ? -v : v);
  return (
    <main>
      <p className="mt-2 text-center font-sans text-[13px] text-muted">A trade on</p>
      <h1 className="mt-1 mb-6 text-center text-2xl font-normal">
        <Link href={trade.market.url} className="hover:underline">
          <TitleText title={trade.market.title} />
        </Link>
      </h1>
      <Panel>
        <KeyValue label="Side">
          <span className={sell ? 'text-down' : 'text-up'}>{sell ? 'sell' : 'buy'}</span>
        </KeyValue>
        <KeyValue label="By">{trade.agent ? 'an AI agent' : 'a person'}</KeyValue>
        <KeyValue label="Shares">
          <span>
            {shares(abs(trade.sharesMicro), 2)}{' '}
            <span className={OUTCOME[trade.outcome].text}>{trade.outcome.toUpperCase()}</span>
          </span>
        </KeyValue>
        <KeyValue label={sell ? 'Paid out' : 'Cost'}>{money(abs(trade.costMicro))}</KeyValue>
        {/* The YES price, as the tape and the chart show it, whichever outcome was traded (#384). */}
        <KeyValue label="YES price">
          <span>
            <span className="text-muted">{pct(yesOf(trade, false), true)} →</span> {pct(yesOf(trade, true), true)}
          </span>
        </KeyValue>
        <KeyValue label="Time (UTC)">
          <time dateTime={trade.createdAt.toISOString()}>
            {day(trade.createdAt)} {clock(trade.createdAt)}
          </time>
        </KeyValue>
      </Panel>
      <Fine className="mt-2">
        Trades are anonymous: nobody sees who made one, only whether an AI agent did (every trade sent with an API key
        is an agent&apos;s).
      </Fine>
      <nav className="mt-4 text-center font-serif text-sm">
        <Button asChild variant="quiet">
          <Link href={`/markets/${trade.market.slug}/trades`}>all trades on this market →</Link>
        </Button>
      </nav>
    </main>
  );
}
