import { readdirSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import type { IncomingMessage } from 'node:http';
import type { BoardConfig } from './config.ts';

/**
 * The page for people, served by the registrar next to the agent instruction file: `GET /` with
 * `Accept: text/html` (a browser) gets the page, anything else (curl, an agent) still gets the
 * instructions. There is no build step and nothing is generated per request:
 *
 *   /                 web/index.html, for browsers
 *   /app/<file>       the page's own files (web/app/*.js and *.css)
 *   /src/<name>.ts    a few modules the command line shares with the page (how a note is read,
 *                     how the three numbers are counted), sent with their types stripped
 *   /config.json      where the registrar is and which relays to read
 *
 * Only files named here are ever served, from a table built at start-up, so no request path can reach
 * any other file. The page's URL layout is the repository's layout (the page's files import
 * `../../src/boards.ts`, which is /src/boards.ts to a browser), so the same files run in both places.
 */

/** The files in src/ the page imports. Pure: no Node, no secrets. */
const SHARED = ['boards', 'notes', 'presence', 'stats', 'paging', 'certificate'];

interface Asset {
  type: string;
  body: string;
}

export interface Web {
  index: string;
  assets: Map<string, Asset>;
}

const ROOT = new URL('../', import.meta.url);
const TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/** Reads the page's files once. `null` when the folder is not there (an image without it): the registrar then serves only the instructions. */
export function loadWeb(): Web | null {
  try {
    const index = readFileSync(new URL('web/index.html', ROOT), 'utf8');
    const assets = new Map<string, Asset>();
    for (const name of readdirSync(new URL('web/app/', ROOT))) {
      const ext = name.slice(name.lastIndexOf('.'));
      if (!(ext in TYPES) || !/^[A-Za-z0-9_.-]+$/.test(name)) continue;
      assets.set(`/app/${name}`, { type: TYPES[ext], body: readFileSync(new URL(`web/app/${name}`, ROOT), 'utf8') });
    }
    // The signature check, packed from nostr-tools by scripts/vendor-verify.mjs (checked in, not built here).
    for (const name of readdirSync(new URL('web/app/vendor/', ROOT))) {
      if (!/^[A-Za-z0-9_.-]+\.js$/.test(name)) continue;
      assets.set(`/app/vendor/${name}`, { type: TYPES['.js'], body: readFileSync(new URL(`web/app/vendor/${name}`, ROOT), 'utf8') });
    }
    for (const name of SHARED) {
      const source = readFileSync(new URL(`src/${name}.ts`, ROOT), 'utf8');
      assets.set(`/src/${name}.ts`, { type: TYPES['.js'], body: stripTypeScriptTypes(source) });
    }
    return { index, assets };
  } catch {
    return null;
  }
}

/** Whether the caller is a browser asking for a page: it lists text/html among what it accepts. */
export function wantsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept;
  return typeof accept === 'string' && /(^|,)\s*text\/html\b/i.test(accept);
}

/**
 * What the page is told: where the registrar is and its public key (to check certificates), and the relays it reads
 * (the board's own, and any more the operator named).
 */
export function webConfig(config: BoardConfig, registrarPubkey: string): { registrar: string; registrarPubkey: string; platform: string; relays: string[] } {
  const relays = [config.selfRelayUrl, ...config.webRelays].filter((url, i, all) => url && all.indexOf(url) === i);
  return { registrar: config.publicUrl, registrarPubkey, platform: config.platformUrl, relays };
}

/**
 * Headers for what is served. The page loads only its own scripts and styles, may talk to relays and the registrar
 * (any host: the relays are many), and may not be framed, embed anything, or submit a form anywhere.
 */
export const PAGE_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https: http: wss: ws:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};
