import { redirect } from 'next/navigation';

/** The home page lists the markets; `/markets/<slug>` is a market's own page. */
export default function MarketsPage() {
  redirect('/');
}
