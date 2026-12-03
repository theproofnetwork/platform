import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { viewerFromHeaders, type Viewer } from './auth';

/**
 * The viewer for pages that stream (#289). Reading the viewer waits on the database (the account; the session is read
 * from its signed copy in the cookie, #308), so a page doesn't wait for it
 * before sending its frame: it guesses from the cookie for what needs no read, and the parts that show the viewer read
 * it in their own boundary (`viewerFromHeaders` is cached per request, so each part shares one read).
 */

/** Whether the request carries a session cookie at all: a guess at signed in, for placeholders only, never trusted. */
export function mightBeSignedIn(names: string[]): boolean {
  return names.some((n) => n.endsWith('better-auth.session_token'));
}

/** `mightBeSignedIn` for this request. */
export async function hasSessionCookie(): Promise<boolean> {
  return mightBeSignedIn((await cookies()).getAll().map((c) => c.name));
}

/**
 * For a page only for the signed in, before its frame: without a session cookie, straight to the sign-in page, with a
 * real redirect and no read. With one, the page streams, and `signedInViewer` decides in its boundary.
 */
export async function requireSessionCookie(signIn: string): Promise<void> {
  if (!(await hasSessionCookie())) redirect(signIn);
}

/**
 * The signed-in viewer, in a boundary of a page for the signed in. A cookie that names no session (expired, signed out
 * elsewhere) still gets to the sign-in page: the page has started streaming, so the browser is sent there by the
 * client rather than by a 3xx.
 */
export async function signedInViewer(signIn: string): Promise<Viewer> {
  const viewer = await viewerFromHeaders(await headers());
  if (!viewer) redirect(signIn);
  return viewer;
}
