import { describe, expect, it } from 'vitest';
import { STATUS_LABEL, STATUS_TEXT } from '@/lib/submissions';
import { openApiDocument } from '@/server/api/openapi';

/** Issue #120: since the backend redesign one run decides a submission, and `verifying` is no longer used. */
describe('how the OpenAPI document and the pages describe verification (issue #120)', () => {
  const text = JSON.stringify(openApiDocument());

  it('I120: the OpenAPI document no longer promises two runs', () => {
    expect(text).not.toMatch(/two (agreeing )?runs|different machines|second run|agreeing runs/i);
  });

  it('I120: submitting a proof says one `verify` run decides it, and what the new submission’s status is', () => {
    const submit = openApiDocument().paths?.['/markets/{id}/submissions']?.post;
    expect(submit?.description).toContain('One run of the verifier’s `verify` entry point decides it.');
    expect(submit?.description).toContain('`snapshotting`');
    expect(submit?.description).toContain('`queued`');
    expect(text).toContain('`verifying`: no longer used.');
  });

  it('I120: a queued submission is shown as queued, not as verifying', () => {
    expect(STATUS_LABEL.queued).toBe('queued');
    expect(STATUS_TEXT.queued).not.toMatch(/two|second/i);
  });
});
