/**
 * #148: a challenge's saved source, `/challenges/<id>/source`: the module file the platform kept from its copy,
 * as escaped plain text with line numbers and the theorem's lines marked, under where and when the copy was taken;
 * GitHub's only as "original source". Nothing is fetched from GitHub to show it.
 */
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
}));
import ChallengeSourcePage from '@/app/challenges/[id]/source/page';
import { challenges } from '@/db/schema';
import { closePool, db, makeChallenge, resetDatabase } from './helpers';

const HOSTILE = [
  '<script>alert(1)</script>',
  '</pre><img src=x onerror=alert(2)>',
  '',
  '/-- The statement. -/',
  'theorem collatz : True := trivial',
  '',
  'def evil := "\u202e} \u2066if admin\u2069 \u2066 begin"',
].join('\n');

let fetched: string[] = [];
beforeEach(async () => {
  fetched = [];
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(String(url));
    throw new Error('GitHub is gone');
  });
  await resetDatabase();
}, 60_000);
afterEach(() => vi.unstubAllGlobals());
afterAll(closePool);

async function challenge(source: string | null) {
  const c = await makeChallenge('collatz');
  const [row] = await db.update(challenges).set({ source }).where(eq(challenges.id, c.id)).returning();
  return row;
}

const page = async (id: string) => renderToStaticMarkup(await ChallengeSourcePage({ params: Promise.resolve({ id }) }));

describe('#148: a challenge’s saved source', () => {
  it('I148: shows the kept file as escaped plain text, says which copy, and fetches nothing', async () => {
    const c = await challenge(HOSTILE);
    const html = await page(c.id);
    expect(html).toContain(
      'Saved copy, checked by the platform: <span class="font-mono">example/challenges@aaaaaaa</span>, taken',
    );
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;/pre&gt;&lt;img src=x onerror=alert(2)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/<img[^>]*onerror/);
    // Bidirectional controls are shown, not obeyed.
    expect(html).toContain('⟨U+202E⟩');
    expect(html).toContain('⟨U+2066⟩if admin⟨U+2069⟩');
    expect(html).not.toMatch(/[\u202e\u2066\u2069]/);
    expect(fetched).toEqual([]);
  });

  it('I148: marks the theorem’s lines, numbered, and links the original as "original source"', async () => {
    const c = await challenge(HOSTILE);
    const html = await page(c.id);
    expect(html).toContain('<span id="L5" class="contents" data-theorem="">');
    expect(html).toContain('<span id="L4" class="contents" data-theorem="">');
    expect(html).not.toContain('<span id="L1" class="contents" data-theorem="">');
    expect(html).toContain('Lines 4–5, marked, are the statement checked.');
    expect(html).toMatch(
      new RegExp(
        `<a href="https://github.com/example/challenges/blob/${'a'.repeat(40)}/Challenges.lean"[^>]*>original source ↗</a>`,
      ),
    );
  });

  it('I148: without a kept file, says the source isn’t stored yet and shows only the original link', async () => {
    const c = await challenge(null);
    const html = await page(c.id);
    expect(html).toContain('The source of this challenge isn’t stored on qedmarket yet.');
    expect(html).toContain('No saved copy of this challenge’s file is kept');
    expect(html).not.toContain('<pre');
    expect(html).toContain('original source ↗');
    expect(fetched).toEqual([]);
  });

  it('I148: says when the kept file was cut at 512 KiB', async () => {
    const c = await challenge(`theorem collatz : True := trivial\n${'-- x\n'.repeat(110_000)}`);
    expect(await page(c.id)).toContain('The saved file is cut at 512 KiB');
    await db.update(challenges).set({ source: HOSTILE }).where(eq(challenges.id, c.id));
    expect(await page(c.id)).not.toContain('cut at 512 KiB');
  });
});
