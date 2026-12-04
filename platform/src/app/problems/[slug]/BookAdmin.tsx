'use client';

import { useEffect, useState } from 'react';
import { Fine, KeyValue, NativeSelect, Note, Panel, SegmentedControl } from '@/components/ui';
import {
  fetchBookExposure,
  fetchMakerSettings,
  marketHasBook,
  patchMakerSettings,
  type BookExposureJson,
  type MakerSettingsJson,
} from '@/lib/book-view';
import { money, shares } from '@/lib/format';
import type { FadeMode } from '@/lib/maker-state';

/** What an admin reads for a maker type's value: the platform's own names. */
const MAKER_NAMES: Record<string, string> = { lmsr: 'LMSR (a smooth curve)', book: 'Book (levels, 1% apart)' };
const makerName = (type: string) => MAKER_NAMES[type] ?? type;

/**
 * An admin's view of the market makers (issue #219), under the market's other admin controls: which maker a market
 * opened from now on gets and whether a book's maker may step back where people's orders give the depth (both are
 * settings of the whole platform: `PATCH /admin/settings`), and, for a market with a book, the maker's exposure and
 * reserve as the spec defines them (`GET /admin/markets/{id}/book`, read only). Nothing here moves money: a maker is
 * fixed when its market opens and its book is never edited, so the settings are the only thing an admin changes.
 */
export function BookAdmin({
  market,
}: {
  market: { id: string; orderCount: number; maker: string; hasBook?: boolean };
}) {
  const hasBook = marketHasBook(market);
  const [settings, setSettings] = useState<MakerSettingsJson | null>(null);
  const [exposure, setExposure] = useState<BookExposureJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    fetchMakerSettings(abort.signal)
      .then(setSettings)
      .catch(() => !abort.signal.aborted && setError('The settings could not be read.'));
    return () => abort.abort();
  }, []);

  // The numbers move with every trade: read again after one.
  useEffect(() => {
    if (!hasBook) return;
    const abort = new AbortController();
    fetchBookExposure(market.id, abort.signal)
      .then(setExposure)
      .catch(() => !abort.signal.aborted && setExposure(null));
    return () => abort.abort();
  }, [hasBook, market.id, market.orderCount]);

  async function change(patch: Parameters<typeof patchMakerSettings>[0]) {
    setBusy(true);
    setError(null);
    try {
      setSettings(await patchMakerSettings(patch));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Market maker" aria-label="Market maker (admin)" className="mt-6">
      {exposure && <Exposure exposure={exposure} />}
      {settings && (
        <div className="mt-3">
          <label className="block text-muted" htmlFor="default-maker">
            New markets get
          </label>
          <NativeSelect
            id="default-maker"
            className="mt-1 w-full max-sm:min-h-11"
            value={settings.defaultMarketMaker}
            disabled={busy}
            onChange={(e) => void change({ defaultMarketMaker: e.target.value })}
          >
            {settings.allowed.defaultMarketMaker.map((type) => (
              <option key={type} value={type}>
                {makerName(type)}
              </option>
            ))}
          </NativeSelect>
          <Fine>Open markets keep the maker they opened with.</Fine>
          <div className="mt-3 text-muted">Book maker steps back</div>
          <SegmentedControl<FadeMode>
            aria-label="Whether a book maker steps back"
            className="mt-1 [&>button]:max-sm:min-h-11"
            value={settings.bookFade}
            disabled={busy}
            onValueChange={(bookFade) => void change({ bookFade })}
            options={[
              { value: 'off', label: 'Never' },
              { value: 'auto', label: 'When people’s orders cover it' },
            ]}
          />
          <Fine>For every book market, now. The maker acts on it once the fade is built.</Fine>
        </div>
      )}
      {!settings && !error && <p className="text-muted">Reading the settings…</p>}
      {error && <Note ok={false}>{error}</Note>}
    </Panel>
  );
}

/** The maker's exposure and reserve (spec 3.4, 7.1), read only. */
function Exposure({ exposure: e }: { exposure: BookExposureJson }) {
  const loss = BigInt(e.lossMicro);
  return (
    <div>
      <KeyValue label="Collateral">{money(e.collateralMicro)}</KeyValue>
      <KeyValue label={loss < 0n ? 'Ahead by' : 'Loses now if the worse side wins'}>
        {money(loss < 0n ? -loss : loss)}
      </KeyValue>
      <KeyValue label="Worst case from here">{money(e.reserveMicro)}</KeyValue>
      <KeyValue label="Left of the collateral">{money(BigInt(e.collateralMicro) - BigInt(e.reserveMicro))}</KeyValue>
      <KeyValue label="Net YES shares sold">{shares(e.positionMicro, 2)}</KeyValue>
      <KeyValue label="Levels traded">
        {e.levels.traded} of {e.levels.total}
      </KeyValue>
      <Fine>
        Worst case: the loss it carries plus what its posted levels could add ({money(e.postedMicro)}), at most{' '}
        {money(e.maxLossMicro)} (b · ln 2).
      </Fine>
    </div>
  );
}
