import { describe, expect, it } from 'vitest';
import { isOpen, withOpen, type Folds } from '@/lib/comment-fold';

/**
 * The fold flags of a nested thread (#365): parent P, its reply C, and C's reply G. The page nests each comment's
 * `<details>` in its parent's, so a comment's thread shows only while every comment above it is open; this
 * models that rule on top of the flags, to check that no fold touches another comment's flag.
 */
interface Node {
  id: string;
  startsOpen: boolean;
  replies: Node[];
}

const thread = (open: { P?: boolean; C?: boolean; G?: boolean } = {}): Node => ({
  id: 'P',
  startsOpen: open.P ?? true,
  replies: [
    {
      id: 'C',
      startsOpen: open.C ?? true,
      replies: [{ id: 'G', startsOpen: open.G ?? true, replies: [] }],
    },
  ],
});

/** What is on screen: each comment that is not under a folded one, as its whole self or as its one folded line. */
function onScreen(node: Node, folds: Folds, under = true): Record<string, 'full' | 'line'> {
  if (!under) return {};
  const open = isOpen(folds, node.id, node.startsOpen);
  return {
    [node.id]: open ? 'full' : 'line',
    ...Object.assign({}, ...node.replies.map((r) => onScreen(r, folds, open))),
  };
}

const none: Folds = new Map();
const fold = (folds: Folds, id: string) => withOpen(folds, id, false);
const show = (folds: Folds, id: string) => withOpen(folds, id, true);

describe('folding nested comments (#365)', () => {
  it('F-365-fold-nest: folding the parent hides its whole thread, and only it', () => {
    expect(onScreen(thread(), none)).toEqual({ P: 'full', C: 'full', G: 'full' });
    expect(onScreen(thread(), fold(none, 'P'))).toEqual({ P: 'line' });
  });

  it('F-365-fold-nest: folding a reply folds only that reply’s own thread', () => {
    expect(onScreen(thread(), fold(none, 'C'))).toEqual({ P: 'full', C: 'line' });
    expect(onScreen(thread(), fold(none, 'G'))).toEqual({ P: 'full', C: 'full', G: 'line' });
    // The comments above and beside it keep their flags.
    expect(isOpen(fold(none, 'C'), 'P', true)).toBe(true);
  });

  it('F-365-fold-nest: showing the parent again leaves a reply folded if it was folded before', () => {
    let folds = fold(none, 'C');
    folds = fold(folds, 'P');
    expect(onScreen(thread(), folds)).toEqual({ P: 'line' });
    folds = show(folds, 'P');
    // C is still folded, and G, under it, is still out of sight.
    expect(onScreen(thread(), folds)).toEqual({ P: 'full', C: 'line' });
    folds = show(folds, 'C');
    expect(onScreen(thread(), folds)).toEqual({ P: 'full', C: 'full', G: 'full' });
  });

  it('F-365-fold-nest: and leaves one that was open open, down to the grandchild', () => {
    let folds = fold(none, 'G');
    folds = fold(folds, 'P');
    folds = show(folds, 'P');
    expect(onScreen(thread(), folds)).toEqual({ P: 'full', C: 'full', G: 'line' });
    folds = fold(folds, 'C');
    folds = show(folds, 'C');
    // Folding and showing C did not open G.
    expect(onScreen(thread(), folds)).toEqual({ P: 'full', C: 'full', G: 'line' });
  });

  it('F-365-fold-nest: a reply that starts folded (a very low score) stays folded under a parent that is folded and shown', () => {
    const low = thread({ C: false });
    expect(onScreen(low, none)).toEqual({ P: 'full', C: 'line' });
    expect(onScreen(low, show(fold(none, 'P'), 'P'))).toEqual({ P: 'full', C: 'line' });
    // Showing it by hand opens it for good, whatever the parent does.
    const shown = show(none, 'C');
    expect(onScreen(low, shown)).toEqual({ P: 'full', C: 'full', G: 'full' });
    expect(onScreen(low, show(fold(shown, 'P'), 'P'))).toEqual({ P: 'full', C: 'full', G: 'full' });
  });

  it('F-365-fold-nest: folded in any order and shown in any order, the thread ends where it started', () => {
    const orders = [
      ['P', 'C', 'G'],
      ['P', 'G', 'C'],
      ['C', 'P', 'G'],
      ['C', 'G', 'P'],
      ['G', 'P', 'C'],
      ['G', 'C', 'P'],
    ];
    for (const folding of orders) {
      let folds = none;
      for (const id of folding) folds = fold(folds, id);
      expect(onScreen(thread(), folds)).toEqual({ P: 'line' });
      for (const showing of orders) {
        let again = folds;
        for (const id of showing) again = show(again, id);
        expect(onScreen(thread(), again)).toEqual({ P: 'full', C: 'full', G: 'full' });
      }
    }
  });

  it('F-365-fold-nest: a fold changes one flag and leaves the flags it was made from alone', () => {
    const before: Folds = new Map([['C', false]]);
    const after = fold(before, 'G');
    expect([...before]).toEqual([['C', false]]);
    expect([...after].sort()).toEqual([
      ['C', false],
      ['G', false],
    ]);
    // A comment never chosen has no flag: it is as it starts.
    expect(isOpen(after, 'P', true)).toBe(true);
    expect(isOpen(after, 'P', false)).toBe(false);
  });
});
