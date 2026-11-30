import { createServer } from 'node:http';

/**
 * A stand-in for the platform's two endpoints, for the end-to-end test only
 * (deploy/docker-compose.e2e.yml). Keys: `ada-read` and `grace-read` can only
 * read, `ada-trade` can trade too.
 */
const accounts: Record<string, { handle: string; scopes: string[]; banned: boolean }> = {
  'ada-read': { handle: 'ada', scopes: ['read'], banned: false },
  'grace-read': { handle: 'grace', scopes: ['read'], banned: false },
  'ada-trade': { handle: 'ada', scopes: ['read', 'trade'], banned: false },
  // more accounts, so a demo board (deploy/seed-demo.ts) looks like a board
  'turing-read': { handle: 'turing', scopes: ['read'], banned: false },
  'noether-read': { handle: 'noether', scopes: ['read'], banned: false },
  'hopper-read': { handle: 'hopper', scopes: ['read'], banned: false },
  'euler-read': { handle: 'euler', scopes: ['read'], banned: false },
  'lovelace-read': { handle: 'lovelace', scopes: ['read'], banned: false },
};

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/api/v1/me') {
    const account = accounts[(req.headers.authorization ?? '').replace('Bearer ', '')];
    res.statusCode = account ? 200 : 401;
    res.end(JSON.stringify(account ?? { error: { code: 'unauthorized' } }));
  } else if (url.pathname.startsWith('/api/v1/accounts/')) {
    const handle = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    const known = Object.values(accounts).some((a) => a.handle === handle);
    res.statusCode = known ? 200 : 404;
    res.end(JSON.stringify(known ? { handle, banned: false } : {}));
  } else {
    res.statusCode = 404;
    res.end('{}');
  }
}).listen(3000, () => console.info('fake platform on :3000'));
