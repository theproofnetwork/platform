import { PenLine } from 'lucide-react';
import type { ChangelogEntry } from '@/lib/changelog';
import { day } from '@/lib/format';
import { Markdown } from './Markdown';

/** The label on a box with a line a person wrote by hand (#221). */
export const TEAM_NOTE_LABEL = 'Written by the team';
/** The tag next to the date of an entry that has such a line. */
export const TEAM_TAG_LABEL = 'By the team';

/** The text of a list, set a little looser than a comment: this page is read through, not skimmed. */
export const LIST = 'text-[15px] leading-relaxed [&_li]:my-1';

/**
 * A line the team wrote by hand, boxed and labelled, so it is told apart from the drafts made from merged pull
 * requests (`lib/changelog.ts`). The box is the page's own tokens, a rule and the light ground, with a stripe of the
 * accent on the left: the label says it in words, so the colour is not what tells. It has no width of its own and
 * the text wraps, so it fits a phone.
 */
function TeamNote({ markdown }: { markdown: string }) {
  return (
    <aside
      aria-label={TEAM_NOTE_LABEL}
      className="my-3 border border-l-[3px] border-rule-strong border-l-accent bg-highlight px-3 py-2.5"
    >
      <p className="flex items-center gap-1.5 font-sans text-xs font-medium text-subtle">
        <PenLine aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0 text-accent" />
        {TEAM_NOTE_LABEL}
      </p>
      <Markdown className={`mt-1 ${LIST}`}>{markdown}</Markdown>
    </aside>
  );
}

/**
 * One entry of the changelog (#221): its date, its title, and its parts in order, the team's lines in a box. An entry
 * with such a line says so beside its date, so it shows when scanning down the page.
 */
export function ChangelogEntryView({ entry }: { entry: ChangelogEntry }) {
  return (
    <article id={entry.id} className="mt-7 scroll-mt-4 border-t border-rule pt-5">
      <h2 className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <a href={`#${entry.id}`} className="font-sans text-[13px] whitespace-nowrap text-muted hover:text-ink">
          <time dateTime={entry.date}>{day(entry.date)}</time>
        </a>
        {entry.human && (
          <span className="inline-flex items-center gap-1 font-sans text-[11px] whitespace-nowrap text-subtle">
            <span aria-hidden="true" className="size-1.5 bg-accent" />
            {TEAM_TAG_LABEL}
          </span>
        )}
        {entry.title && <span className="font-serif text-lg leading-snug font-normal">{entry.title}</span>}
      </h2>
      <div className="mt-2">
        {entry.parts.map((part, i) =>
          part.human ? (
            <TeamNote key={i} markdown={part.markdown} />
          ) : (
            <Markdown key={i} className={LIST}>
              {part.markdown}
            </Markdown>
          ),
        )}
      </div>
    </article>
  );
}
