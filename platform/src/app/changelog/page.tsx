import type { Metadata } from 'next';
import { Markdown } from '@/components/Markdown';
import { ProsePage } from '@/components/Prose';
import { BoxHeading, EmptyState, SectionHeading } from '@/components/ui';
import { CHANGELOG, ROADMAP } from '@/lib/changelog-source';
import { day } from '@/lib/format';
import { changelogFeedPath, changelogPath } from '@/lib/nav';

export const metadata: Metadata = {
  title: 'Changelog · qedmarket',
  description: 'What changed on qedmarket, newest first, and what comes next.',
  alternates: { canonical: changelogPath, types: { 'application/atom+xml': changelogFeedPath } },
};

/** The text of a list, set a little looser than a comment: this page is read through, not skimmed. */
const LIST = 'text-[15px] leading-relaxed [&_li]:my-1';

/**
 * What changed on the site and what comes next (#221). The entries are `CHANGELOG.md` and the roadmap is
 * `ROADMAP.md`, both in the repository and read into the build (`lib/changelog-source.ts`): a pull request that
 * changes what people see adds a line, and a person edits the wording. The same entries are the Atom feed.
 */
export default function ChangelogPage() {
  return (
    <ProsePage
      title="Changelog"
      intro={
        <>
          What changed on qedmarket, newest first. What comes next is in the{' '}
          <a href="#roadmap" className="underline underline-offset-2 hover:text-ink">
            roadmap
          </a>
          . Follow along with the{' '}
          <a href={changelogFeedPath} className="underline underline-offset-2 hover:text-ink">
            Atom feed
          </a>
          .
        </>
      }
    >
      {CHANGELOG.length === 0 && <EmptyState>Nothing is written down yet.</EmptyState>}
      {CHANGELOG.map((entry) => (
        <article key={entry.id} id={entry.id} className="mt-7 scroll-mt-4 border-t border-rule pt-5">
          <h2 className="flex flex-wrap items-baseline gap-x-3">
            <a href={`#${entry.id}`} className="font-sans text-[13px] whitespace-nowrap text-muted hover:text-ink">
              <time dateTime={entry.date}>{day(entry.date)}</time>
            </a>
            {entry.title && <span className="font-serif text-lg leading-snug font-normal">{entry.title}</span>}
          </h2>
          <Markdown className={`mt-2 ${LIST}`}>{entry.body}</Markdown>
        </article>
      ))}

      <section id="roadmap" className="mt-12 scroll-mt-4 border-t border-rule pt-5">
        <SectionHeading as="h2">Roadmap</SectionHeading>
        <p className="mt-2 text-[15px] leading-relaxed text-subtle">
          What we are working on and what comes next. No dates are promised. Each line links to its issue on GitHub.
        </p>
        {ROADMAP.map((group) => (
          <div key={group.title} className="mt-4">
            <BoxHeading className="mb-0">{group.title}</BoxHeading>
            <Markdown className={LIST}>{group.body}</Markdown>
          </div>
        ))}
      </section>
    </ProsePage>
  );
}
