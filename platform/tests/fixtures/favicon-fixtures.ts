/**
 * Small pictures and a fake website for the icon tests: nothing here touches the network.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bytes that start like a PNG and are `length` long. Enough for the checks, which read the first bytes. */
export function png(length = 120, fill = 7): Uint8Array {
  const out = new Uint8Array(length).fill(fill);
  out.set(PNG_SIGNATURE);
  return out;
}

export function jpeg(length = 80): Uint8Array {
  const out = new Uint8Array(length).fill(1);
  out.set([0xff, 0xd8, 0xff, 0xe0]);
  return out;
}

export function webp(length = 80): Uint8Array {
  const out = new Uint8Array(length).fill(2);
  out.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  return out;
}

/** An ICO file holding the given images, each as a PNG or as bitmap bytes, with the sizes they declare. */
export function ico(entries: { size: number; data: Uint8Array }[]): Uint8Array {
  const header = 6 + entries.length * 16;
  const total = header + entries.reduce((n, e) => n + e.data.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true);
  view.setUint16(4, entries.length, true);
  let offset = header;
  entries.forEach((e, i) => {
    const at = 6 + i * 16;
    out[at] = e.size >= 256 ? 0 : e.size;
    out[at + 1] = e.size >= 256 ? 0 : e.size;
    view.setUint16(at + 4, 1, true);
    view.setUint16(at + 6, 32, true);
    view.setUint32(at + 8, e.data.length, true);
    view.setUint32(at + 12, offset, true);
    out.set(e.data, offset);
    offset += e.data.length;
  });
  return out;
}

/** Bitmap-style ICO entry data (starts with a 40-byte BITMAPINFOHEADER size, not a PNG). */
export function bitmap(length = 100): Uint8Array {
  const out = new Uint8Array(length).fill(3);
  out.set([40, 0, 0, 0]);
  return out;
}

export const SVG_OK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123"/></svg>';

/** An SVG with the usual Inkscape or Illustrator furniture: an XML declaration, a doctype, namespaces, a gradient by `#id`. */
export const SVG_INKSCAPE = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" width="32" height="32">
  <defs><linearGradient id="g"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>
  <metadata><rdf:RDF><rdf:Description rdf:about=""/></rdf:RDF></metadata>
  <rect width="32" height="32" fill="url(#g)" style="fill:url(#g);stroke:none"/>
  <use xlink:href="#g"/>
</svg>`;

export const enc = (s: string) => new TextEncoder().encode(s);

/** A page with these `<head>` lines. */
export function page(head: string): string {
  return `<!doctype html><html><head><title>Example</title>${head}</head><body>Hello</body></html>`;
}

export type Route =
  | { status?: number; body?: Uint8Array | string; type?: string; headers?: Record<string, string> }
  | ((req: { url: string; headers: Headers }) => Response);

/** What a fake site was asked: the address, the method and the headers of each request. */
export interface Asked {
  url: string;
  headers: Headers;
  redirect: RequestRedirect | undefined;
}

/**
 * A `fetch` that answers from a table of addresses and records what it was asked. An address that is not in the table
 * is a network error (a site that is down).
 */
export function fakeFetch(routes: Record<string, Route>) {
  const asked: Asked[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    asked.push({ url, headers, redirect: init?.redirect });
    const route = routes[url];
    if (!route) throw new TypeError(`network error: ${url}`);
    if (typeof route === 'function') return route({ url, headers });
    const body = typeof route.body === 'string' ? enc(route.body) : route.body;
    return new Response(body ? new Uint8Array(body) : null, {
      status: route.status ?? 200,
      headers: { ...(route.type ? { 'Content-Type': route.type } : {}), ...route.headers },
    });
  };
  return { fetch: impl as typeof fetch, asked };
}

export const redirectTo = (location: string, status = 302): Route => ({ status, headers: { Location: location } });
