import { describe, expect, it } from 'vitest';
import { byOrder, type Ordered } from '@/lib/comment-order';

const now = Date.parse('2027-01-10T12:00:00Z');
const c = (id: string, hoursAgo: number, replyCount = 0, reactions = 0, score = 0): Ordered => ({
  id,
  createdAt: new Date(now - hoursAgo * 3_600_000).toISOString(),
  replyCount,
  reactions: reactions ? [{ count: reactions }] : [],
  score,
});

describe('comment order', () => {
  const old = c('a', 48, 0, 0);
  const busy = c('b', 6, 3, 4);
  const fresh = c('c', 1, 0, 0);
  const ids = (sort: Parameters<typeof byOrder>[0]) => [old, busy, fresh].toSorted(byOrder(sort, now)).map((x) => x.id);

  it('I78: replies follow the discussion’s sort: newest, oldest, most replies, relevant', () => {
    expect(ids('new')).toEqual(['c', 'b', 'a']);
    expect(ids('old')).toEqual(['a', 'b', 'c']);
    expect(ids('replies')).toEqual(['b', 'c', 'a']);
    // Relevant: a comment with replies and reactions beats a newer one with none, until age wears it down.
    expect(ids('relevant')).toEqual(['b', 'c', 'a']);
  });

  it('I365: "top" puts the highest score first, the newer first among equals, whatever the replies and age', () => {
    const low = c('a', 48, 5, 5, -2);
    const high = c('b', 100, 0, 0, 7);
    const tie1 = c('c', 10, 0, 0, 1);
    const tie2 = c('d', 2, 0, 0, 1);
    const order = [low, high, tie1, tie2].toSorted(byOrder('top', now)).map((x) => x.id);
    expect(order).toEqual(['b', 'd', 'c', 'a']);
  });
});
