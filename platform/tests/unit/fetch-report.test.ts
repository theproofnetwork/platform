import { describe, expect, it } from 'vitest';
import { FetchReport } from '@/lib/contract';

const fetched = { kind: 'fetched', sha256: 'a'.repeat(64), bundleSha256: 'b'.repeat(64), bytes: 10, keptFile: null };

describe('#78: a fetch report’s line count', () => {
  it('is optional, so a node from before it is still understood', () => {
    expect(FetchReport.parse(fetched)).not.toHaveProperty('lineCount');
    expect(FetchReport.parse({ ...fetched, lineCount: 0 })).toMatchObject({ lineCount: 0 });
    expect(FetchReport.parse({ ...fetched, lineCount: 2_147_483_647 })).toMatchObject({ lineCount: 2_147_483_647 });
  });

  it('is a count that fits the column, or the report is refused', () => {
    for (const bad of [-1, 1.5, 2_147_483_648, '12', null])
      expect(FetchReport.safeParse({ ...fetched, lineCount: bad }).success, String(bad)).toBe(false);
  });
});
