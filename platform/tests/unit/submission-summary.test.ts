import { describe, expect, it } from 'vitest';
import { submissionSummary, UNSEEN } from '@/lib/submission-summary';

describe('a closed market', () => {
  it('I48: tells submissions being verified from a pass', () => {
    expect(submissionSummary(['queued'])).toBe('Verifying 1 submission.');
    expect(submissionSummary(['queued', 'snapshotting', 'rejected'])).toBe('Verifying 2 submissions; 1 did not pass.');
    expect(submissionSummary(['rejected', 'passed'])).toBe('A submission passed: the market resolves YES shortly.');
  });

  it('issue #144: an empty list or only failed ones never says that nothing was submitted', () => {
    // Others' pending and failed submissions are hidden, so none in sight doesn't mean none was made.
    expect(submissionSummary([])).toBe(UNSEEN);
    expect(submissionSummary(['rejected', 'couldnt_finish'])).toBe(UNSEEN);
    expect(UNSEEN).not.toMatch(/no submission|none passed/i);
  });
});
