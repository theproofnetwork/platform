import { institutionOfSegment } from '@/lib/institutions';
import { logoEtag, logoHeaders } from '@/lib/institution-logo';
import { institutionLogoFile } from '@/server/institution-logos';
import { rankedInstitutions } from '@/server/views';

export const dynamic = 'force-dynamic';

/** What a missing icon answers: a short-lived 404, so a page that asks while the icon is being made finds it soon. */
const NOT_FOUND_HEADERS = { 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' };

/**
 * One institution's icon, from our own copy (`institution_logos`): the page's `<img>` asks this site, never the
 * institution's, so a visitor's browser tells no one else that it looked. An institution the ranking doesn't show, one
 * without an icon and one an admin blocked answer the same 404: nothing says which. The bytes were checked when they were
 * kept; they go out with their own type, `nosniff`, a policy that allows nothing to run or load, and a day in any cache.
 */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const segment = (await params).name;
  const shown = await rankedInstitutions();
  const name = institutionOfSegment(
    segment,
    shown.map((i) => i.name),
  );
  const file = name === null ? null : await institutionLogoFile(name);
  if (file === null) return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS });
  const etag = logoEtag(file.fetchedAt, file.bytes.length);
  const headers = logoHeaders(file.mime, file.bytes.length, etag);
  if (req.headers.get('if-none-match') === etag) {
    headers.delete('Content-Length');
    return new Response(null, { status: 304, headers });
  }
  return new Response(new Uint8Array(file.bytes), { status: 200, headers });
}
