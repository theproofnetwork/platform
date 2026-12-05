import { cardVerifier, CHANGE_WINDOW_MS, type CardJson } from '@/lib/cards';
import { forecast } from '@/lib/forecast';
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
      markets: (byProblem.get(row.problem.id) ?? [row]).map((m) => {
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
 * What a problem's open markets say together about when it gets solved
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
  const f = forecast(
    open.map((m) => ({ at: at(m), price: yesOf(m), weight: weightOf(m, m.reference) })),
    now.getTime(),
  );
  const before = forecast(
    open.map((m) => ({ at: at(m), price: dayAgo.get(m.id) ?? yesOf(m), weight: weightOf(m, m.reference) })),
    now.getTime() - CHANGE_WINDOW_MS,
  );
  return {
    now,
    markets: open.map((m, i) => ({
      id: m.id,
      slug: m.slug,
      dueAt: m.dueAt,
      yes: yesOf(m),
      yesDayAgo: dayAgo.get(m.id) ?? null,
      fitted: f?.curve[i]?.price ?? yesOf(m),
      weight: weightOf(m, m.reference),
    })),
    expectedAt: f?.expected == null ? null : new Date(f.expected),
    expectedDayAgoAt: before?.expected == null ? null : new Date(before.expected),
    solvedByLast: f?.solvedByLast ?? null,
    monotone: f?.monotone ?? true,
  };
}
