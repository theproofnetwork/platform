import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Job, jobFileContent } from '../../src/runner/contract.ts';
import { rerunScript } from '../../src/runner/docker-commands.ts';
import { makeJob } from './helpers.ts';

describe('F-003 contract: locators are untrusted input', () => {
  it('accepts a well-formed job', () => {
    expect(Job.safeParse(makeJob()).success).toBe(true);
  });

  it.each([
    ['an http repository', (j: Job) => { j.submission.git.repoUrl = 'http://github.com/x/y'; }],
    ['a short commit id', (j: Job) => { j.submission.git.commit = 'abc123'; }],
    ['an image pinned by tag', (j: Job) => { j.verifier.image = 'ghcr.io/x/verifier:latest'; }],
    ['a module name with a space', (j: Job) => { j.submission.module = 'Solution; rm -rf /'; }],
    ['a module name with a newline', (j: Job) => { j.submission.module = 'Solution\nEOF'; }],
    ['a theorem name with a quote', (j: Job) => { j.challenge.theorem = "main'\"$(id)"; }],
    ['an unknown extra field', (j: Job) => { Object.assign(j.submission, { extra: 1 }); }],
  ])('rejects %s', (_name, mutate) => {
    const job = makeJob();
    mutate(job);
    expect(Job.safeParse(job).success).toBe(false);
  });

  it('accepts Unicode Lean names', () => {
    const job = makeJob({ submissionModule: 'Lösung.Hauptsatz_α' });
    expect(Job.safeParse(job).success).toBe(true);
  });

  it('never lets a valid job break out of the re-run script', () => {
    // Whatever names pass validation, the job is one line, so the quoted heredoc can't be closed early.
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 40 }), (name) => {
        const job = makeJob({ submissionModule: name });
        if (!Job.safeParse(job).success) return;
        expect(jobFileContent(job)).not.toContain('\n');
        expect(rerunScript(job).split('\n')).toHaveLength(7);
      }),
    );
  });
});
