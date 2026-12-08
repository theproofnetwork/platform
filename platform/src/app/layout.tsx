import type { Metadata } from 'next';
import { connection } from 'next/server';
import { Analytics } from '@/components/Analytics';
import { ConfirmBanner } from '@/components/ConfirmBanner';
import { Footer } from '@/components/Footer';
import { Navbar } from '@/components/Navbar';
import { StatsBanner } from '@/components/StatsBanner';
import { TermsBanner } from '@/components/TermsBanner';
import { termsPrompt } from '@/lib/terms';
import { viewerFromHeaders } from '@/server/auth';
import { headers } from 'next/headers';
import { Suspense } from 'react';
import 'katex/dist/katex.min.css';
import './globals.css';
import { agentAlternates } from '@/lib/crawlers';
import { pageUrl } from '@/server/site';

const DESCRIPTION = 'Prediction markets on mathematical statements, resolved by machine-checked proofs.';

/** Per request, like the page: the preview's URL needs the origin, read from the env at runtime. */
export function generateMetadata(): Metadata {
  // The site's link preview (`app/preview`), for every page without its own.
  const preview = {
    url: pageUrl('/preview'),
    width: 1200,
    height: 630,
    alt: 'qedmarket: prediction markets for math problems',
  };
  return {
    title: 'qedmarket',
    description: DESCRIPTION,
    openGraph: {
      type: 'website',
      siteName: 'qedmarket',
      title: 'qedmarket',
      description: DESCRIPTION,
      images: [preview],
    },
    twitter: { card: 'summary_large_image', title: 'qedmarket', description: DESCRIPTION, images: [preview] },
    // Agents find the machine-readable docs from any page.
    alternates: agentAlternates(),
  };
}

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
  return (
    <html lang="en">
      <body>
        {/* The site's numbers read the database too, so they stream in behind the frame with no placeholder: no room
            is held for a bar that may not come (none when no number is worth showing, or it was closed, #372). */}
        <Suspense fallback={null}>
          <StatsBanner />
        </Suspense>
        {/* The banners need the viewer, a read of the database: they follow the frame rather than hold it (#289). */}
        <Suspense fallback={null}>
          <ViewerBanners />
        </Suspense>
        <Navbar />
        <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">{children}</div>
        <Footer />
        {tracker && <Analytics {...tracker} />}
      </body>
    </html>
  );
}

/** The banners a signed-in viewer may see: confirm the email address, agree to the current terms. */
async function ViewerBanners() {
  const viewer = await viewerFromHeaders(await headers());
  return (
    <>
      <ConfirmBanner signedIn={viewer !== null} />
      <TermsBanner prompt={viewer ? termsPrompt(viewer.account.termsVersion) : null} />
    </>
  );
}
