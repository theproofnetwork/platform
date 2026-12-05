import { describe, expect, it } from 'vitest';
import { STATUS_LABEL, STATUS_TEXT } from '@/lib/submissions';
import { openApiDocument } from '@/server/api/openapi';

/** Issue #120: since the backend redesign one run decides a submission, and `verifying` is no longer used. */
describe('how the OpenAPI document and the pages describe verification (issue #120)', () => {
  const text = JSON.stringify(openApiDocument());

  it('I120: the OpenAPI document no longer promises two runs', () => {
    expect(text).not.toMatch(/two (agreeing )?runs|different machines|second run|agreeing runs/i);
  });

  it('I120: submitting a proof says one run of the selected method decides it, and what the new submission’s status is', () => {
    const submit = openApiDocument().paths?.['/markets/{id}/submissions']?.post;
    expect(submit?.description).toContain('One run of the selected method’s entry point decides it.');
    expect(submit?.description).toContain('`snapshotting`');
    expect(submit?.description).toContain('`queued`');
    expect(text).toContain('`verifying`: no longer used.');
  });

  // M1ngXU's review of #147: these held even with the new texts reverted.
  it('I120: the status says `queued` waits for a machine or runs, and one run decides it', () => {
    expect(text).toContain(
      '`queued`: its run of the selected submission method waits for a machine or is running; one run decides it.',
    );
  });

  it('I120: submitting again returns your own submission, and after `stalled` queues a new one only in time', () => {
    const submit = openApiDocument().paths?.['/markets/{id}/submissions']?.post?.description;
    expect(submit).toContain(
      'The same method, locator and field values return your own existing submission, or anyone’s `passed` one',
    );
    expect(submit).toContain(
      'After `couldnt_finish` or `stalled` a new one is queued while the market is open: before its due date, or, for its submitter, within 2 days of a `couldnt_finish` also past the due date',
    );
    expect(submit).toContain(
      'A `stalled` submission keeps the markets it counts for from resolving NO, even after a new one of the same locators is rejected, until an admin retries it or gives it up.',
    );
    expect(text).toContain(
      'it keeps the markets it counts for from resolving NO until an admin retries it or gives it up.',
    );
  });

  it('I120: a queued submission is shown as queued, not as verifying', () => {
    expect(STATUS_LABEL.queued).toBe('queued');
    expect(STATUS_TEXT.queued).not.toMatch(/two|second/i);
  });
});
