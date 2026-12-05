'use client';

import { useCallback, useEffect, useState } from 'react';
import { Fine, KeyValue, Note, Panel, SegmentedControl } from '@/components/ui';
import {
  fetchBookFadeMarket,
  fetchBookFadeSettings,
  marketHasBook,
  patchBookFadeMarket,
  type BookFadeMarketJson,
} from '@/lib/book-view';
import { money } from '@/lib/format';
import type { FadeMode } from '@/lib/maker-state';
import { MigrateMarket } from './BookMigration';

/** What an admin reads for a maker type's value: the platform's own names. */
const MAKER_NAMES: Record<string, string> = { lmsr: 'LMSR', book: 'Order book' };
const makerName = (type: string) => MAKER_NAMES[type] ?? type;

const FADE_WORDS: Record<FadeMode, string> = { off: 'Off', auto: 'Auto' };

const STATE_WORDS = {
  whole: 'every level quoted',
  faded: 'quotes pulled',
  layered: 'quoted again around today’s price',
};

/**
 * An admin's view of this market's maker (issue #219), under the market's other admin controls. Only this market:
 * which maker it has; an open LMSR market can move to the book (`BookMigration.tsx`), which changes the maker and no
 * balance; a book market shows what its maker stands to lose, as the fade engine reports it (`GET /admin/book-fade/{id}`,
 * read only), and whether its maker steps back for this market alone (`PATCH /admin/book-fade/{id}`). What applies to
 * every market (the maker of new markets, the fade for all, moving many markets) is on the admin dashboard's Settings.
 */
export function BookAdmin({
  market,
  onDone,
}: {
  market: { id: string; orderCount: number; maker: string; hasBook?: boolean; status?: string; dueAt?: string };
  /** Reads the market again, after it moved to the order book (`BookMigration.tsx`). */
  onDone?: () => void;
}) {
  const hasBook = marketHasBook(market);
  const [siteMode, setSiteMode] = useState<FadeMode | null>(null);
  const [read, setFade] = useState<BookFadeMarketJson | null>(null);
  // A market without a book shows none of a book’s numbers (the page also keys this panel by market).
  const fade = hasBook ? read : null;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The numbers move with every trade: read again after one.
  useEffect(() => {
    if (!hasBook) return;
    const abort = new AbortController();
    fetchBookFadeMarket(market.id, abort.signal)
      .then(setFade)
      .catch(() => !abort.signal.aborted && setFade(null));
    fetchBookFadeSettings(abort.signal)
      .then((s) => setSiteMode(s.mode))
      .catch(() => !abort.signal.aborted && setSiteMode(null));
    return () => abort.abort();
  }, [hasBook, market.id, market.orderCount]);

  const change = useCallback(async (run: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  const own = fade?.modeSource === 'market' ? fade.mode : 'setting';

  return (
    <Panel title="Market maker (admin)" aria-label="Market maker (admin)" className="mt-6">
      <KeyValue label={market.dueAt ? `This market (due ${market.dueAt.slice(0, 10)})` : 'This market'}>
        {makerName(hasBook ? 'book' : market.maker)}
        {market.status ? ` · ${market.status}` : ''}
      </KeyValue>
      {fade?.applies && <Exposure fade={fade} />}
      {fade?.applies && (
        <div className="mt-3">
          <div className="text-muted">Steps back where traders’ orders give the depth</div>
          <SegmentedControl<'setting' | FadeMode>
            aria-label="Whether this market’s maker steps back"
            className="mt-1 [&>button]:max-sm:min-h-11"
            value={own}
            disabled={busy}
            onValueChange={(v) =>
              void change(async () => setFade(await patchBookFadeMarket(market.id, v === 'setting' ? null : v)))
            }
            options={[
              { value: 'setting', label: siteMode ? `Site setting (${FADE_WORDS[siteMode]})` : 'Site setting' },
              { value: 'off', label: 'Off' },
              { value: 'auto', label: 'Auto' },
            ]}
          />
          <Fine>
            For this market only. Auto: as traders’ orders near the price grow, it pulls a quarter of its quotes at a
            time, and re-quotes a quarter at a time as they go.
          </Fine>
        </div>
      )}
      {/* An open LMSR market can move to the book (#219). */}
      {!hasBook && market.status === 'open' && <MigrateMarket marketId={market.id} onDone={onDone} />}
      <Fine>
        The maker of new markets, the fade for all markets and moving many markets are on the admin dashboard, under
        Settings.
      </Fine>
      {error && <Note ok={false}>{error}</Note>}
    </Panel>
  );
}

/** The maker's exposure and reserve (spec 3.4, 7.1) as the fade engine reports them, read only. */
function Exposure({ fade }: { fade: BookFadeMarketJson }) {
  const m = fade.money;
  const faded = fade.levels.filter((l) => l.status === 'faded').length;
  return (
    <div>
      <KeyValue label="Collateral">{money(m.budgetMicro)}</KeyValue>
      <KeyValue label="Loses now if the worse side wins">{money(m.exposureMicro)}</KeyValue>
      <KeyValue label="On hold for its quotes">{money(m.postedReserveMicro)}</KeyValue>
      <KeyValue label="Worst case from here">{money(m.reserveMicro)}</KeyValue>
      <KeyValue label="Left of the collateral">{money(m.headroomMicro)}</KeyValue>
      <KeyValue label="The book now">
        {STATE_WORDS[fade.state]}
        {faded > 0 ? ` (${faded} out)` : ''}
      </KeyValue>
      <Fine>Worst case is its loss now plus what its quotes could add; never above the collateral.</Fine>
    </div>
  );
}
