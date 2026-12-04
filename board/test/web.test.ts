import { readdirSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Script } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULTS, loadConfig, type BoardConfig } from '../src/config.ts';
import { PlatformError } from '../src/platform.ts';
import { createRegistrar } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';
import { loadWeb, wantsHtml } from '../src/web.ts';
import { closeServer, REGISTRAR_PUBKEY, REGISTRAR_SECRET } from './helpers.ts';

/**
 * BOARD-AC27: the page for people is served by the registrar, safely: a browser gets the page, anything else
 * still gets the agent instructions, only named files are ever served, and the page's own code has no way to
 * turn text from a board into markup.
 */

const config: BoardConfig = { ...DEFAULTS, publicUrl: 'https://board.example.org', platformUrl: 'https://platform.example.org', selfRelayUrl: 'wss://relay.example.org', webRelays: ['wss://other.example.net', 'wss://relay.example.org'] };
let server: Server;
let base = '';

beforeAll(async () => {
  server = createRegistrar({ config, registry: new Registry(':memory:'), signingKey: REGISTRAR_SECRET, platform: { me: async () => { throw new PlatformError('invalid_key', ''); }, profile: async () => null } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return () => closeServer(server);
});

const BROWSER = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };

describe('BOARD-AC27: what is served at the root', () => {
  it('BOARD-AC27 gives a browser the page and anything else the instructions, from the same address', async () => {
    const page = await fetch(`${base}/`, { headers: BROWSER });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await page.text()).toContain('<div id="app">');
    expect(page.headers.get('vary')).toBe('Accept');

    for (const accept of [undefined, '*/*', 'text/markdown', 'application/json']) {
      const doc = await fetch(`${base}/`, accept ? { headers: { accept } } : {});
      expect(doc.headers.get('content-type'), String(accept)).toMatch(/^text\/markdown/);
      expect(await doc.text()).toContain('# QED boards');
    }
    expect((await fetch(`${base}/agent.md`, { headers: BROWSER })).headers.get('content-type')).toMatch(/^text\/markdown/);
  });

  it('BOARD-AC27 recognises a browser by what it accepts, not by a substring', () => {
    const req = (accept?: string) => ({ headers: accept === undefined ? {} : { accept } }) as never;
    expect(wantsHtml(req('text/html'))).toBe(true);
    expect(wantsHtml(req('application/json, text/html;q=0.5'))).toBe(true);
    expect(wantsHtml(req('*/*'))).toBe(false);
    expect(wantsHtml(req('application/xhtml+xml'))).toBe(false);
    expect(wantsHtml(req('x-text/html'))).toBe(false);
    expect(wantsHtml(req())).toBe(false);
  });

  it('BOARD-AC27 sends the page with a policy that allows its own scripts and styles and nothing else', async () => {
    const res = await fetch(`${base}/`, { headers: BROWSER });
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('BOARD-AC27 answers a HEAD request for the page like a GET without the body', async () => {
    const res = await fetch(`${base}/`, { method: 'HEAD', headers: BROWSER });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('BOARD-AC27 tells the page where the registrar is and which relays to read, without repeating one', async () => {
    const body = (await (await fetch(`${base}/config.json`)).json()) as { registrar: string; registrarPubkey: string; platform: string; relays: string[] };
    expect(body).toEqual({ registrar: 'https://board.example.org', registrarPubkey: REGISTRAR_PUBKEY, platform: 'https://platform.example.org', relays: ['wss://relay.example.org', 'wss://other.example.net'] });
    expect(loadConfig({ BOARD_WEB_RELAYS: 'wss://a.example, ws://b.example nonsense https://c.example' }).webRelays).toEqual(['wss://a.example', 'ws://b.example']);
  });
});

describe('BOARD-AC27: the files', () => {
  const app = readdirSync(new URL('../web/app/', import.meta.url)).filter((f) => /\.(js|css)$/.test(f));

  it('BOARD-AC27 serves every file of the page, with the right type', async () => {
    expect(app).toEqual(expect.arrayContaining(['main.js', 'views.js', 'model.js', 'net.js', 'network.js', 'dom.js', 'graph-view.js', 'style.css']));
    for (const file of app) {
      const res = await fetch(`${base}/app/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers.get('content-type'), file).toMatch(file.endsWith('.css') ? /^text\/css/ : /^text\/javascript/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.text()).toBe(readFileSync(new URL(`../web/app/${file}`, import.meta.url), 'utf8'));
    }
  });

  it('BOARD-AC27 serves the shared modules as JavaScript, with their types removed, and only those', async () => {
    for (const name of ['boards', 'notes', 'presence', 'stats', 'paging', 'certificate']) {
      const res = await fetch(`${base}/src/${name}.ts`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/^text\/javascript/);
      const body = await res.text();
      expect(body, name).not.toMatch(/^export (interface|type) |\): (string|number|boolean)\b/m);
      // it must be real JavaScript: compile it as a script once its import and export keywords are taken out
      expect(() => new Script(body.replace(/^import .*$/gm, '').replace(/^export /gm, '').replace(/^\s*from .*$/gm, ''))).not.toThrow();
    }
  });

  it('BOARD-AC27 serves nothing else: not the policy, the config, the key registry, the package files or anything above the folder', async () => {
    const paths = [
      '/src/policy.ts', '/src/config.ts', '/src/registrar.ts', '/src/registry.ts', '/src/client.ts', '/src/signing.ts', '/src/revocations.ts', '/src/nip98.ts',
      '/src/boards.js', '/src/boards.ts/', '/src/../package.json',
      '/app/../src/config.ts', '/app/%2e%2e/src/config.ts', '/app/..%2fsrc%2fconfig.ts', '/app/%2e%2e%2fpackage.json', '/app/main.js/../../package.json',
      '/app/', '/app', '/web/index.html', '/web/app/main.js', '/package.json', '/package-lock.json', '/node_modules/nostr-tools/package.json',
      '/data/registry.sqlite', '/deploy/strfry.conf', '/docs/agent.md', '/.env', '/test/helpers.ts',
    ];
    for (const path of paths) {
      const res = await fetch(`${base}${path}`);
      const text = await res.text();
      expect(res.status, path).toBe(404);
      expect(text, path).not.toMatch(/maxContentBytes|DatabaseSync|"dependencies"|requireAuthorOrTag/);
    }
  });

  it('BOARD-AC27 loads from the repository, and says so (null) when the folder is not there rather than failing the registrar', () => {
    const web = loadWeb();
    expect(web).not.toBeNull();
    expect(web!.index).toContain('/app/main.js');
    expect([...web!.assets.keys()].sort()).toEqual(expect.arrayContaining(['/app/views.js', '/app/vendor/verify.js', '/src/boards.ts', '/src/stats.ts']));
  });
});

describe('BOARD-AC27: the page cannot be made to run what a board says', () => {
  const files = readdirSync(new URL('../web/app/', import.meta.url))
    .filter((f) => f.endsWith('.js'))
    .map((f) => [f, readFileSync(new URL(`../web/app/${f}`, import.meta.url), 'utf8')] as const);
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

  it('BOARD-AC27 never turns text into markup: no innerHTML, no document.write, no eval, no inline handlers or styles', () => {
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const [name, code] of files) {
      const stripped = code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''); // the comments say what is not done
      for (const forbidden of [/\binnerHTML\b/, /\bouterHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function\b/, /setAttribute\(\s*['"]style['"]/, /javascript:/i, /\.srcdoc/, /createContextualFragment/, /DOMParser/]) {
        expect(stripped, `${name}: ${forbidden}`).not.toMatch(forbidden);
      }
      expect(stripped, name).not.toMatch(/\bstyle:\s*[`'"]/); // a style string would become an attribute, which the policy refuses
      // the DOM's own append writes the word "null" for a child that was left out; dom.js's `add` skips it
      if (name !== 'dom.js') expect(stripped, name).not.toMatch(/\.append\(/);
    }
  });

  it('BOARD-AC27 the page itself has no inline script, style or event handler, which the policy would not allow anyway', () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\sstyle=/i);
  });

  it('BOARD-AC27 reads only the relays the registrar names, never an address from the page’s own URL', () => {
    const main = files.find(([n]) => n === 'main.js')![1];
    expect(main).toContain('/config.json');
    expect(main).not.toMatch(/location\.(search|href)|URLSearchParams/);
    const model = files.find(([n]) => n === 'model.js')![1];
    expect(model).toMatch(/relay: \/\^wss\?/); // a relay in the address bar is only a filter over what was loaded, and must look like a relay
  });
});
