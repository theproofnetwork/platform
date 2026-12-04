import type { RankingSort } from '@/lib/ranking';

/** The traders' columns, in order, with what each heading says and means (#77): the ranking's and an institution's board. */
export const RANKING_COLUMNS: { sort: RankingSort; phrase: string; label: string; title: string }[] = [
  {
    sort: 'netWorth',
    phrase: 'net worth',
    label: 'Net worth',
    title: 'Cash plus open positions at today’s prices, rounded',
  },
  {
    sort: 'realised',
    phrase: 'realised profit',
    label: 'Realised',
    title: 'Profit in resolved markets, rounded',
  },
  { sort: 'winRate', phrase: 'win rate', label: 'Win rate', title: 'Share of resolved markets with a profit' },
  { sort: 'volume', phrase: 'volume', label: 'Volume', title: 'Total traded, rounded' },
  { sort: 'opened', phrase: 'markets opened', label: 'Opened', title: 'Markets they opened' },
  { sort: 'proofs', phrase: 'accepted proofs', label: 'Proofs', title: 'Proofs that passed' },
];
