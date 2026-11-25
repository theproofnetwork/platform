import type { Metadata } from 'next';
import { connection } from 'next/server';
import { Analytics } from '@/components/Analytics';
import { ConfirmBanner } from '@/components/ConfirmBanner';
import { Footer } from '@/components/Footer';
import { Navbar } from '@/components/Navbar';
import { viewerFromHeaders } from '@/server/auth';
import { headers } from 'next/headers';
import 'katex/dist/katex.min.css';
import './globals.css';

export const metadata: Metadata = {
  title: 'proofexchange',
  description: 'Prediction markets on mathematical statements, resolved by machine-checked proofs.',
  // Agents find the machine-readable docs from any page.
  alternates: { types: { 'application/json': '/api/v1/openapi.json' } },
};

/**
 * Page analytics, when `UMAMI_URL` and `UMAMI_WEBSITE_ID` are both set: read
 * per request, so turning it on or off is an env change and a restart, not a
 * rebuild. Counts only on `BETTER_AUTH_URL`'s host.
 */
function analytics(): { src: string; websiteId: string; domain: string } | null {
  const url = process.env.UMAMI_URL?.trim().replace(/\/+$/, '');
  const websiteId = process.env.UMAMI_WEBSITE_ID?.trim();
  const site = process.env.BETTER_AUTH_URL ?? process.env.APP_URL;
  if (!url || !websiteId || !site) return null;
  return { src: `${url}/script.js`, websiteId, domain: new URL(site).hostname };
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  // Render per request, so the env above is read at runtime, not baked in at build.
  await connection();
  const tracker = analytics();
  const signedIn = (await viewerFromHeaders(await headers())) !== null;
  return (
    <html lang="en">
      <body>
        <ConfirmBanner signedIn={signedIn} />
        <Navbar />
        <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">{children}</div>
        <Footer />
        {tracker && <Analytics {...tracker} />}
      </body>
    </html>
  );
}
