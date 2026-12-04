/**
 * The changelog and the roadmap (#221): two Markdown files in the repository, `CHANGELOG.md` and `ROADMAP.md`, read
 * into entries here. Pure, so the page, the Atom feed and the tests all read them alike.
 *
 * A file is a heading, some text that is only for people reading it on GitHub, and then sections that start with a
 * line `## …`. In the changelog a section is an entry: `## 2026-12-04`, or `## 2026-12-04 A short title`, then its
 * list. In the roadmap a section is a group, `## Building now`, and its list.
 */

export interface ChangelogEntry {
  /**
   * The anchor of the entry on the page and its id in the feed: its date, and `-2`, `-3` for a later entry of the
   * same day. The oldest entry of a day keeps the plain date, so adding an entry never changes the id of one that
   * a feed reader has already seen.
   */
  id: string;
  /** The day it was merged, `YYYY-MM-DD`. */
  date: string;
  title: string | null;
  /** Markdown: the entry's list. */
  body: string;
}

export interface RoadmapGroup {
  title: string;
  /** Markdown: the group's list. */
  body: string;
}

interface Section {
  heading: string;
  body: string;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,}) *$/;
const SECTION = /^ {0,3}## +(\S.*?)(?: +#+)? *$/;

/**
 * The `## …` sections of a Markdown text, in order: each one's heading line without the marks, and the lines under
 * it up to the next one, trimmed. A `## ` inside a fenced code block is code, not a heading. What comes before the
 * first section is dropped.
 */
export function splitSections(text: string): Section[] {
  const sections: { heading: string; lines: string[] }[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    let heading: RegExpExecArray | null = null;
    if (fence === null) {
      fence = FENCE_OPEN.exec(line)?.[1] ?? null;
      if (fence === null) heading = SECTION.exec(line);
    } else {
      const closes = FENCE_CLOSE.exec(line)?.[1];
      if (closes && closes[0] === fence[0] && closes.length >= fence.length) fence = null;
    }
    if (heading) sections.push({ heading: heading[1], lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return sections.map((s) => ({ heading: s.heading, body: s.lines.join('\n').trim() }));
}

/** Whether `date` is `YYYY-MM-DD` and a day that exists (not `2026-02-30`). */
export function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const at = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(date);
}

/** The heading of an entry: a date, and after it, with or without a dash or colon, a title. */
const ENTRY_HEADING = /^(\d{4}-\d{2}-\d{2})(?:(?:\s*[-–—:·]\s+|\s+)(\S.*))?$/;

/**
 * The entries of `CHANGELOG.md`, newest first. A section whose heading does not start with a real date, and one with
 * nothing under it, is left out (the test of the file in the repository fails on both, so one never ships). Entries
 * of the same day stay in the order they were written, the first being the newer.
 */
export function parseChangelog(text: string): ChangelogEntry[] {
  const found: Omit<ChangelogEntry, 'id'>[] = [];
  for (const { heading, body } of splitSections(text)) {
    const m = ENTRY_HEADING.exec(heading);
    if (!m || !isCalendarDate(m[1]) || !body) continue;
    found.push({ date: m[1], title: m[2]?.trim() || null, body });
  }
  // Stable: the same day keeps its written order. ISO dates sort as text.
  const newestFirst = found
    .map((e, order) => ({ e, order }))
    .sort((a, b) => (a.e.date === b.e.date ? a.order - b.order : a.e.date < b.e.date ? 1 : -1))
    .map(({ e }) => e);
  // Counted from the oldest, so an entry added on top never takes an id away from one below it.
  const seen = new Map<string, number>();
  const withIds: ChangelogEntry[] = [];
  for (const e of [...newestFirst].reverse()) {
    const n = (seen.get(e.date) ?? 0) + 1;
    seen.set(e.date, n);
    withIds.push({ ...e, id: n === 1 ? e.date : `${e.date}-${n}` });
  }
  return withIds.reverse();
}

/** The groups of `ROADMAP.md`, in the order written; a group with nothing under it is left out. */
export function parseRoadmap(text: string): RoadmapGroup[] {
  return splitSections(text)
    .filter((s) => s.body)
    .map((s) => ({ title: s.heading, body: s.body }));
}
