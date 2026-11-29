import { describe, expect, it } from 'vitest';
import { followCountShown, ownFollow } from '@/app/problems/[slug]/FollowButton';

/**
 * The follower count in a problem's header (issue #77): the viewer's own follow shows at once, and a poll
 * that brings a count with it in doesn't add it a second time (#78's review).
 */
describe('I78: the follower count beside the star', () => {
  it('adds our own follow at once', () => {
    expect(followCountShown(4, ownFollow(4, null, true))).toBe(5);
    expect(followCountShown(4, ownFollow(4, null, false))).toBe(3);
  });

  it('counts our follow once when a poll brings a count that has it', () => {
    const own = ownFollow(4, null, true);
    expect(followCountShown(5, own)).toBe(5);
  });

  it('follow then stop before a poll comes back to the count', () => {
    const once = ownFollow(4, null, true);
    expect(followCountShown(4, ownFollow(4, once, false))).toBe(4);
  });

  it('a toggle after a poll starts from the polled count', () => {
    const before = ownFollow(4, null, true);
    // The poll brought 5, our follow in it; now we stop.
    expect(followCountShown(5, ownFollow(5, before, false))).toBe(4);
  });

  it('never shows fewer than nobody', () => {
    expect(followCountShown(0, ownFollow(0, null, false))).toBe(0);
  });
});
