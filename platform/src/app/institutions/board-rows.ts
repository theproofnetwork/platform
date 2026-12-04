import type { RankRow } from '@/app/ranking/RankingRows';
import type { ranking } from '@/server/views';

/**
 * What `ranking()` returns for a row, as `RankingTable` takes it: amounts as strings of micro-units. Written out as the
 * ranking page does, so a field added to the table's row is a type error here until this takes it too.
 */
export function rankRows(rows: Awaited<ReturnType<typeof ranking>>): RankRow[] {
  return rows.map((r) => ({
    rank: r.rank,
    listed: r.listed,
    handle: r.handle,
    isBot: r.isBot,
    official: r.official,
    institution: r.institution,
    institutionHidden: r.institutionHidden,
    netWorthMicro: r.netWorthMicro.toString(),
    profitMicro: r.profitMicro.toString(),
    realisedMicro: r.realisedMicro === null ? null : r.realisedMicro.toString(),
    winRate: r.winRate,
    volumeMicro: r.volumeMicro.toString(),
    openedMarkets: r.openedMarkets,
    proofs: r.proofs,
  }));
}
