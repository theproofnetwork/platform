import { redirect } from 'next/navigation';

/** The home page lists the markets; each is shown on its problem's page, `/problems/<slug>`. */
export default function MarketsPage() {
  redirect('/');
}
