/** Scalar, pinned: the script and the fonts it asks for. */
const SCALAR = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.72.1';
/**
 * The package's own file, not jsDelivr's default (a minified copy it makes), and
 * its hash: if the CDN ever served something else, the browser would refuse to run
 * it (issue #40). Matches the sha256 jsDelivr lists for the file. After changing the
 * version: `curl -sL <url> | openssl dgst -sha384 -binary | base64`.
 */
export const SCALAR_SCRIPT = `${SCALAR}/dist/browser/standalone.js`;
export const SCALAR_INTEGRITY = 'sha384-U11tb2XnKvmwt8RlTvnwUnYgrN+ur4Xyh9htLhjajWNR/Oyl5AX5DEz00qRmlrmK';

/**
 * The API reference, rendered by Scalar from `/api/v1/openapi.json`
 * (`server/api/openapi.ts`). Scalar comes from jsDelivr at a pinned version,
 * so this page sends a Content-Security-Policy of its own that allows it.
 */
export const HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>API · qedmarket</title>
  </head>
  <body>
    <script id="api-reference" data-url="/api/v1/openapi.json"></script>
    <script src="${SCALAR_SCRIPT}" integrity="${SCALAR_INTEGRITY}" crossorigin="anonymous"></script>
  </body>
</html>`;

export const CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.scalar.com",
  "font-src 'self' data: https://cdn.jsdelivr.net https://fonts.scalar.com",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
