import { afterAll, describe, expect, it } from 'vitest';
import { GET } from '@/app/healthz/route';
import journal from '../../drizzle/meta/_journal.json';
import { closePool } from './helpers';

afterAll(closePool);

/** What the uptime monitor reads (issue #30). */
describe('GET /healthz', () => {
  it('reaches the database and says which commit is running', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({ status: 'ok', database: 'ok', version: expect.any(String) });
    // The newest migration the test database ran: the journal's last entry (issue #241).
    expect(body.migration).toBe(journal.entries.at(-1)?.when);
    expect(body.commit).toMatch(/^[0-9a-f]{40}(-dirty)?$/);
    expect(new Date(body.startedAt).toString()).not.toBe('Invalid Date');
  });
});
