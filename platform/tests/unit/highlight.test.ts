import { describe, expect, it } from 'vitest';
import { highlightLean, MAX_HIGHLIGHT_LINE, MAX_HIGHLIGHT_TOTAL } from '@/server/highlight';

describe('Lean highlighting (issue #77)', () => {
  it('colours a statement, line by line', async () => {
    const t = (await highlightLean('theorem foo (n : ℕ) : n + 0 = n := by simp\n-- done'))!;
    expect(t).toHaveLength(2);
    expect(t[0].map((x) => x.text).join('')).toBe('theorem foo (n : ℕ) : n + 0 = n := by simp');
    expect(t[0].find((x) => x.text === 'theorem')?.color).toMatch(/^#[0-9A-F]{6}$/i);
  });

  it('shows a statement with a huge line plain, so the page doesn’t grow by its tokens', async () => {
    expect(await highlightLean(`theorem x : ${'a '.repeat(MAX_HIGHLIGHT_LINE)}`)).toBeNull();
    // Nor many lines just under the line limit (#78's review).
    const dense = Array.from({ length: Math.ceil(MAX_HIGHLIGHT_TOTAL / 1000) + 1 }, () => 'a '.repeat(500)).join('\n');
    expect(await highlightLean(dense)).toBeNull();
  });
});
