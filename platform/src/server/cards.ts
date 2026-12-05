import { cardVerifier, CHANGE_WINDOW_MS, type CardJson } from '@/lib/cards';
import { forecast, forecastGroups, forecastPair } from '@/lib/forecast';
import { weightOf } from '@/lib/maker-ui';
import { shownYes } from '@/lib/reference-price';
import { marketsOfProblems, priceHistories, pricesAt, type MarketView } from './views';

/** Points in a card's price history. */
export const CARD_HISTORY_POINTS = 40;

/**
 * The cards (issue #77) for list rows, one per row's problem: every market on
 * it with its price now and a day ago and a short history. Three queries for
 * the whole list, whatever its length.
 */
export async function cardsFor(rows: MarketView[], now = new Date()): Promise<CardJson[]> {
  const byProblem = await marketsOfProblems([...new Set(rows.map((r) => r.problem.id))]);
  const ids = [...byProblem.values()].flat().map((m) => m.id);
  const [histories, dayAgo] = await Promise.all([
    priceHistories(ids, CARD_HISTORY_POINTS, now),
    pricesAt(ids, new Date(now.getTime() - CHANGE_WINDOW_MS)),
  ]);
  return rows.map((row) => {
    const v = row.verifier;
    return {
      problem: { id: row.problem.id, number: row.problem.number, slug: row.problem.slug, title: row.problem.title },
      verifier: cardVerifier(v),
      markets: (byProblem.get(row.problem.id) ?? [row])
        .filter((m) => forecastPair(m) === forecastPair(row))
        .map((m) => {
          // What the page shows as the market's price: its reference price when it has one (issue #219).
          const yes = shownYes(m.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5, m.reference);
          return {
            id: m.id,
            slug: m.slug,
            label: m.label,
            dueAt: m.dueAt.toISOString(),
            status: m.status,
            resolvedOutcome: m.resolvedOutcome,
            yes,
            maker: m.maker,
            b: m.b,
            depth: m.reference ? { makerDepth: m.reference.makerDepth, realDepth: m.reference.realDepth } : null,
            yesDayAgo: m.status === 'resolved' ? null : (dayAgo.get(m.id) ?? null),
            volumeMicro: m.volumeMicro.toString(),
            history: (histories.get(m.id) ?? []).map((p) => ({ at: p.at.toISOString(), yes: p.yes })),
          };
        }),
      focus: row.id,
      now: now.toISOString(),
    };
  });
}

/**
 * What each challenge and verifier pair's open markets say about when it gets solved
 * (`lib/forecast.ts`), now and a day ago: `GET /problems/{id}/forecast`.
 */
export async function problemForecast(problemId: string, now = new Date()) {
  const list = (await marketsOfProblems([problemId])).get(problemId) ?? [];
  const yesNow = (m: MarketView) => shownYes(m.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5, m.reference);
  // In the fit's own order (due date, then price), so `fitted` lines up with each market.
  const open = list
    .filter((m) => m.status === 'open')
    .toSorted((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || yesNow(a) - yesNow(b));
  const dayAgo = await pricesAt(
    open.map((m) => m.id),
    new Date(now.getTime() - CHANGE_WINDOW_MS),
  );
  const yesOf = yesNow;
  const at = (m: MarketView) => m.dueAt.getTime();
  const series = forecastGroups(open).map((group) => {
    const { challenge, verifier } = group[0];
    const current = forecast(
      group.map((m) => ({ at: at(m), price: yesOf(m), weight: weightOf(m, m.reference) })),
      now.getTime(),
    );
    const before = forecast(
      group.map((m) => ({ at: at(m), price: dayAgo.get(m.id) ?? yesOf(m), weight: weightOf(m, m.reference) })),
      now.getTime() - CHANGE_WINDOW_MS,
    );
    return {
      challenge: { id: challenge.id, slug: challenge.slug, title: challenge.title },
      verifier: { id: verifier.id, name: verifier.name, slug: verifier.slug },
      markets: group.map((m, i) => ({
        id: m.id,
        slug: m.slug,
        dueAt: m.dueAt,
        yes: yesOf(m),
        yesDayAgo: dayAgo.get(m.id) ?? null,
        fitted: current?.curve[i]?.price ?? yesOf(m),
        weight: weightOf(m, m.reference),
      })),
      expectedAt: current?.expected == null ? null : new Date(current.expected),
      expectedDayAgoAt: before?.expected == null ? null : new Date(before.expected),
      solvedByLast: current?.solvedByLast ?? null,
      monotone: current?.monotone ?? true,
    };
  });
  const only = series.length === 1 ? series[0] : null;
  const byMarket = new Map(series.flatMap((group) => group.markets.map((m) => [m.id, m] as const)));
  return {
    now,
    series,
    markets: open.map((m) => byMarket.get(m.id)!),
    expectedAt: only?.expectedAt ?? null,
    expectedDayAgoAt: only?.expectedDayAgoAt ?? null,
    solvedByLast: only?.solvedByLast ?? null,
    monotone: series.every((group) => group.monotone),
  };
}
