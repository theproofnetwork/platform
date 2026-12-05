import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Headless Chrome over the DevTools protocol, for checks only a browser can make
 * (what a Content-Security-Policy lets run). No test dependency: Node's own
 * WebSocket and fetch. `CHROME_PATH` names the binary; without it the usual
 * macOS and Linux places are tried.
 */
const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((p): p is string => !!p);

export const chromePath = CANDIDATES.find((p) => existsSync(p)) ?? null;

export interface Page {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Console and log messages, CSP refusals among them. */
  messages: string[];
  evaluate<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}

export async function openPage(url: string): Promise<Page> {
  if (!chromePath) throw new Error('no Chrome found; set CHROME_PATH');
  const profile = mkdtempSync(join(tmpdir(), 'csp-chrome-'));
  const port = 9300 + Math.floor(Math.random() * 600);
  const proc: ChildProcess = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
  for (let i = 0; i < 100 && targets.length === 0; i += 1) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const target = targets.find((t) => t.type === 'page');
  if (!target) throw new Error('Chrome did not start');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map<number, (v: Record<string, unknown>) => void>();
  const messages: string[] = [];
  ws.onmessage = (event) => {
    const data = JSON.parse(String(event.data));
    if (data.id && pending.has(data.id)) {
      pending.get(data.id)!(data.result ?? data.error ?? {});
      pending.delete(data.id);
    } else if (data.method === 'Log.entryAdded') {
      messages.push(String(data.params.entry.text));
    } else if (data.method === 'Runtime.consoleAPICalled') {
      messages.push(data.params.args.map((a: { value?: unknown }) => String(a.value)).join(' '));
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      id += 1;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Log.enable');
  await send('Runtime.enable');
  await send('Page.enable');
  const loaded = new Promise<void>((resolve) => {
    const previous = ws.onmessage!;
    ws.onmessage = (event) => {
      previous.call(ws, event);
      if (JSON.parse(String(event.data)).method === 'Page.loadEventFired') resolve();
    };
  });
  await send('Page.navigate', { url });
  await loaded;
  return {
    send,
    messages,
    async evaluate<T>(expression: string) {
      const out = (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as {
        result?: { value?: T };
      };
      return out.result?.value as T;
    },
    async close() {
      ws.close();
      proc.kill();
      await new Promise((r) => setTimeout(r, 200));
      // Chrome lets go of its profile a moment after it is killed; on Windows the removal can be refused (EPERM) for a while.
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // A profile left in the temp folder is not a failed test.
      }
    },
  };
}
