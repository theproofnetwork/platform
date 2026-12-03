import Link from 'next/link';
import { ExactTime } from '@/components/ExactTime';
import { cn, ScrollArea, Table, TableBody, Td, Th, Tip } from '@/components/ui';
import { day } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { submissionPath } from '@/lib/paths';
import { shortId } from '@/lib/problem-numbers';
import { currentStepText } from '@/lib/run-progress';
import {
  isExport,
  isPending,
  locatorName,
  messageParts,
  repoName,
  shortCommit,
  STATUS_LABEL,
  statusClass,
  type SubmissionJson,
} from '@/lib/submissions';
import { TitleText } from '@/components/TitleText';

/** A submission with the problem it is for, where a list spans problems (the portfolio). */
export type MySubmission = SubmissionJson & { problem?: { number: number; slug: string; title: string } };

/**
 * The viewer's own submissions (#78), newest first: when (to its page), the problem with `showProblem`, the commit
 * and the status (also to its page), a pending one in ink with the step its run is at (#301). On the portfolio and on
 * a problem's page, so a person can follow their proofs while they wait for a verdict.
 */
export function MySubmissions({ items, showProblem = false }: { items: MySubmission[]; showProblem?: boolean }) {
  return (
    <ScrollArea>
      <Table>
        <thead>
          <tr>
            <Th>Submitted</Th>
            {showProblem && <Th className="pl-4">Problem</Th>}
            <Th className="pl-4">Commit</Th>
            <Th className="pl-4">Status</Th>
          </tr>
        </thead>
        <TableBody>
          {items.map((s) => {
            const git = isExport(s.locator) ? null : s.locator.git;
            // While it waits: the step its run is at (#301). The status links to its page, which has all the steps.
            const step = isPending(s.status) && s.status !== 'stalled' ? currentStepText(s.progress) : null;
            const status = (
              <Link href={submissionPath(s.id)} className={cn(statusClass(s.status), 'hover:underline')}>
                {step ?? STATUS_LABEL[s.status]}
                {s.reason && !isPending(s.status) && <span className="text-faint"> ({s.reason})</span>}
              </Link>
            );
            return (
              <tr key={s.id}>
                <Td className="whitespace-nowrap">
                  <Link href={submissionPath(s.id)} className="underline">
                    <ExactTime at={s.createdAt} focusable={false}>
                      {day(s.createdAt)}
                    </ExactTime>
                  </Link>
                </Td>
                {showProblem && (
                  <Td className="max-w-80 truncate pl-4 font-serif">
                    {s.problem ? (
                      <Link href={problemPath(s.problem)} className="hover:underline">
                        <span className="mr-1.5 font-mono text-xs text-muted">{shortId(s.problem.number)}</span>
                        <TitleText title={s.problem.title} />
                      </Link>
                    ) : (
                      '—'
                    )}
                  </Td>
                )}
                <Td className="pl-4 font-mono text-[13px]">
                  {git ? (
                    <a
                      href={`${git.repoUrl}/commit/${git.commit}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:underline"
                    >
                      {repoName(git.repoUrl)}@{shortCommit(git.commit)}
                    </a>
                  ) : (
                    locatorName(s.locator)
                  )}
                </Td>
                <Td className="pl-4">
                  {s.message && !isPending(s.status) ? (
                    <Tip content={messageParts(s.message).words}>{status}</Tip>
                  ) : (
                    status
                  )}
                </Td>
              </tr>
            );
          })}
        </TableBody>
      </Table>
    </ScrollArea>
  );
}
