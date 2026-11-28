import { describe, expect, it } from 'vitest';
import { choiceTracker } from '@/components/ui/NativeSelect';

/** A tracker whose "next task" runs when the test says so. */
function tracked() {
  const later: (() => void)[] = [];
  const tracker = choiceTracker((run) => later.push(run));
  return { tracker, nextTask: () => later.splice(0).forEach((run) => run()) };
}

describe('Select: when a sort menu submits', () => {
  it('submits a choice made with the pointer at once', () => {
    const { tracker } = tracked();
    expect(tracker.change()).toBe(true);
  });

  it('waits for Enter after an arrow key changed the closed select, as Chrome on Windows does', () => {
    const { tracker, nextTask } = tracked();
    expect(tracker.keydown('ArrowDown')).toBe(false);
    expect(tracker.change()).toBe(false); // in the key's default action
    nextTask();
    expect(tracker.keydown('ArrowDown')).toBe(false);
    expect(tracker.change()).toBe(false);
    nextTask();
    expect(tracker.keydown('Enter')).toBe(true);
    expect(tracker.keydown('Enter')).toBe(false); // once
  });

  it('submits a choice made in the opened list: Space then Enter needs no second Enter', () => {
    const { tracker, nextTask } = tracked();
    expect(tracker.keydown(' ')).toBe(false); // opens the list; the page sees no keys while it is open
    nextTask();
    expect(tracker.change()).toBe(true); // Enter in the list made the choice
  });

  it('submits after an arrow key opened the list, as on macOS', () => {
    const { tracker, nextTask } = tracked();
    tracker.keydown('ArrowDown');
    nextTask();
    expect(tracker.change()).toBe(true);
  });

  it('counts a waiting change as made when focus leaves, once', () => {
    const { tracker, nextTask } = tracked();
    expect(tracker.blur()).toBe(false);
    tracker.keydown('ArrowDown');
    expect(tracker.change()).toBe(false);
    nextTask();
    expect(tracker.blur()).toBe(true);
    expect(tracker.blur()).toBe(false);
    expect(tracker.keydown('Enter')).toBe(false);
  });

  it('forgets a waiting change once a choice is made with the pointer', () => {
    const { tracker, nextTask } = tracked();
    tracker.keydown('ArrowDown');
    tracker.change();
    nextTask();
    expect(tracker.change()).toBe(true);
    expect(tracker.keydown('Enter')).toBe(false);
  });
});
