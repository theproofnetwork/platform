/**
 * Starts the page in a browser: reads what to show from the registrar that served it (`/config.json`: the registrar's own
 * address and the relays to read first), loads the signature check, and mounts the app. The relays come from there, never
 * from the page's own address, so a link cannot point the page at another relay. If the signature check cannot be loaded
 * the page does not start: it would otherwise show what relays say without checking it.
 */
import { createNet } from './net.js';
import { mountApp } from './views.js';

const root = document.getElementById('app');

try {
  const { verifyEvent } = await import('./vendor/verify.js');
  const res = await fetch('/config.json', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`the page's own settings answered ${res.status}`);
  const config = await res.json();
  // Without the registrar's key nothing can be told from a stranger's note, so the page would show what relays say unchecked.
  if (!/^[0-9a-f]{64}$/.test(String(config.registrarPubkey ?? ''))) throw new Error("the registrar's public key is not in the page's settings");
  mountApp(root, {
    net: createNet({ verify: verifyEvent }),
    verify: verifyEvent,
    config: {
      registrar: String(config.registrar ?? ''),
      registrarPubkey: config.registrarPubkey,
      platform: typeof config.platform === 'string' ? config.platform : undefined,
      relays: (Array.isArray(config.relays) ? config.relays : []).filter((r) => typeof r === 'string' && /^wss?:\/\//.test(r)),
    },
    now: () => Date.now() / 1000,
    hash: {
      get: () => window.location.hash,
      set: (value) => {
        if (window.location.hash !== value) window.history.replaceState(null, '', value);
      },
      onChange: (cb) => window.addEventListener('hashchange', cb),
    },
  });
} catch (error) {
  const p = document.createElement('p');
  p.className = 'notice error';
  p.textContent = `The page could not start: ${error instanceof Error ? error.message : String(error)}`;
  root.replaceChildren(p);
}
