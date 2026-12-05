'use client';

import { useCallback, useEffect, useState } from 'react';
import { Fine, KeyValue, NativeSelect, Note, Panel, SegmentedControl } from '@/components/ui';
import {
  fetchBookFadeMarket,
  fetchBookFadeSettings,
  fetchMakerSettings,
  marketHasBook,
  patchBookFadeMarket,
  patchBookFadeSettings,
  patchDefaultMaker,
  type BookFadeMarketJson,
  type MakerSettingsJson,
} from '@/lib/book-view';
import { money } from '@/lib/format';
import type { FadeMode } from '@/lib/maker-state';
import { MigrateMarket, MigrateMarkets } from './BookMigration';

/** What an admin reads for a maker type's value: the platform's own names. */
const MAKER_NAMES: Record<string, string> = { lmsr: 'LMSR (a smooth curve)', book: 'Book (levels, 1% apart)' };
const makerName = (type: string) => MAKER_NAMES[type] ?? type;

const STATE_WORDS = {
  whole: 'every level quoted',
  faded: 'quotes pulled',
  layered: 'quoted again around today’s price',
};

/**
 * An admin's view of the market makers (issue #219), under the market's other admin controls: which maker a market
 * opened from now on gets (`PATCH /admin/settings`), whether book makers may step back where people's orders give the
 * depth, for all of them and for this market alone (`PATCH /admin/book-fade` and `/admin/book-fade/{id}`), and, for a
 * market with a book, what its maker stands to lose, as the fade engine reports it (`GET /admin/book-fade/{id}`, read
 * only). Nothing here moves money: a book is never edited once it is set. An admin may also move an open LMSR market
 * to the book, this one or many (`BookMigration.tsx`), which changes the maker and no balance.
 */
export function BookAdmin({
  market,
  onDone,
}: {
  market: { id: string; orderCount: number; maker: string; hasBook?: boolean; status?: string };
  /** Reads the market again, after it moved to the order book (`BookMigration.tsx`). */
  onDone?: () => void;
}) {
  const hasBook = marketHasBook(market);
  const [settings, setSettings] = useState<MakerSettingsJson | null>(null);
  const [fadeMode, setFadeMode] = useState<FadeMode | null>(null);
  const [fade, setFade] = useState<BookFadeMarketJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    const fail = () => !abort.signal.aborted && setError('The settings could not be read.');
    fetchMakerSettings(abort.signal).then(setSettings).catch(fail);
    fetchBookFadeSettings(abort.signal)
      .then((s) => setFadeMode(s.mode))
      .catch(fail);
    return () => abort.abort();
  }, []);

  // The numbers move with every trade: read again after one.
  useEffect(() => {
    if (!hasBook) return;
    const abort = new AbortController();
    fetchBookFadeMarket(market.id, abort.signal)
      .then(setFade)
      .catch(() => !abort.signal.aborted && setFade(null));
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
    <Panel title="Market maker" aria-label="Market maker (admin)" className="mt-6">
      {fade?.applies && <Exposure fade={fade} />}
      {settings && fadeMode && (
        <div className="mt-3">
          <label className="block text-muted" htmlFor="default-maker">
            New markets get
          </label>
          <NativeSelect
            id="default-maker"
            className="mt-1 w-full max-sm:min-h-11"
            value={settings.defaultMarketMaker}
            disabled={busy}
            onChange={(e) => void change(async () => setSettings(await patchDefaultMaker(e.target.value)))}
          >
            {settings.allowed.defaultMarketMaker.map((type) => (
              <option key={type} value={type}>
                {makerName(type)}
              </option>
            ))}
          </NativeSelect>
          <Fine>Open markets keep the maker they opened with.</Fine>
          <div className="mt-3 text-muted">Book makers pull quotes</div>
          <SegmentedControl<FadeMode>
            aria-label="Whether book makers pull quotes"
            className="mt-1 [&>button]:max-sm:min-h-11"
            value={fadeMode}
            disabled={busy}
            onValueChange={(mode) =>
              void change(async () => {
                setFadeMode((await patchBookFadeSettings(mode)).mode);
                if (hasBook) setFade(await fetchBookFadeMarket(market.id));
              })
            }
            options={[
              { value: 'off', label: 'Never' },
              { value: 'auto', label: 'When people’s orders cover it' },
            ]}
          />
          <Fine>
            For every book market. As people’s orders near the price grow, it pulls a quarter of its quotes at a time,
            up to the whole side, and re-quotes them a quarter at a time as the orders go.
          </Fine>
          {fade?.applies && (
            <>
              <div className="mt-3 text-muted">This market</div>
              <SegmentedControl<'setting' | FadeMode>
                aria-label="Whether this market’s maker pulls quotes"
                className="mt-1 [&>button]:max-sm:min-h-11"
                value={own}
                disabled={busy}
                onValueChange={(v) =>
                  void change(async () => setFade(await patchBookFadeMarket(market.id, v === 'setting' ? null : v)))
                }
                options={[
                  { value: 'setting', label: 'As for all' },
                  { value: 'off', label: 'Never' },
                  { value: 'auto', label: 'When covered' },
                ]}
              />
            </>
          )}
        </div>
      )}
      {!settings && !error && <p className="text-muted">Reading the settings…</p>}
      {/* An open LMSR market can move to the book (#219), and so can every open one at once. */}
      {!hasBook && market.status === 'open' && <MigrateMarket marketId={market.id} onDone={onDone} />}
      <MigrateMarkets onDone={onDone} />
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
