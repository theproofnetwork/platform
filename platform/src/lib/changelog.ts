/**
 * The changelog and the roadmap (#221): two Markdown files in the repository, `CHANGELOG.md` and `ROADMAP.md`, read
 * into entries here. Pure, so the page, the Atom feed and the tests all read them alike.
 *
 * A file is a heading, some text that is only for people reading it on GitHub, and then sections that start with a
 * line `## …`. In the changelog a section is an entry: `## 2026-12-04`, or `## 2026-12-04 A short title`, then its
 * list. In the roadmap a section is a group, `## Building now`, and its list.
 *
 * A line a person wrote by hand is a quote that starts with {@link TEAM_MARK}: `> **From the team:** …`. It is plain
 * Markdown, so it reads as a quote on GitHub too, and the page shows it in a box. Lines without it are drafts, made
 * from the merged pull requests. Only the changelog has it: a roadmap is all by hand.
 */

/** What starts a line written by a person, after the `> `. */
export const TEAM_MARK = '**From the team:**';

export interface ChangelogPart {
  /** Written by a person: a quote that started with {@link TEAM_MARK}, which is not in `markdown` any more. */
  human: boolean;
  /** Markdown, never empty. */
  markdown: string;
}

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
  /** Markdown: the entry as it is written, marks and all. */
  body: string;
  /** `body` in order, the lines a person wrote apart from the rest. */
  parts: ChangelogPart[];
  /** Whether any of the entry was written by a person. */
  human: boolean;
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

/** For each line: whether it is part of a fenced code block, its fences included. */
function inCode(lines: readonly string[]): boolean[] {
  let fence: string | null = null;
  return lines.map((line) => {
    if (fence === null) {
      fence = FENCE_OPEN.exec(line)?.[1] ?? null;
      return fence !== null;
    }
    const closes = FENCE_CLOSE.exec(line)?.[1];
    if (closes && closes[0] === fence[0] && closes.length >= fence.length) fence = null;
    return true;
  });
}

const lines = (text: string) => text.split(/\r\n|\r|\n/);

/** `text` without the blank lines around it; the first line keeps its indentation, which means something in Markdown. */
const trimBlank = (text: string) => text.replace(/^(?:[ \t]*\n)+/, '').trimEnd();

/**
 * The `## …` sections of a Markdown text, in order: each one's heading line without the marks, and the lines under
 * it up to the next one, trimmed. A `## ` inside a fenced code block is code, not a heading. What comes before the
 * first section is dropped.
 */
export function splitSections(text: string): Section[] {
  const sections: { heading: string; lines: string[] }[] = [];
  const all = lines(text);
  const code = inCode(all);
  all.forEach((line, i) => {
    const heading = code[i] ? null : SECTION.exec(line);
    if (heading) sections.push({ heading: heading[1], lines: [] });
    else sections.at(-1)?.lines.push(line);
  });
  return sections.map((s) => ({ heading: s.heading, body: trimBlank(s.lines.join('\n')) }));
}

/** A line that starts a note by the team: a quote, at most three spaces in, with the mark; the rest of the line. */
const TEAM_LINE = new RegExp(`^ {0,3}>[ \\t]?${TEAM_MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*(.*)$`);
/** A line of a quote, which keeps a note going. */
const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/;

/**
 * `markdown` in order, with the notes by the team apart from the rest. A note is a quote that starts with
 * {@link TEAM_MARK}, from that line to the end of the quote (a line that is not part of it, a blank one too); the mark
 * is taken off. A line that looks like a note inside a fenced code block, or indented four spaces, is code. Parts
 * that would be empty are left out.
 */
export function splitTeamNotes(markdown: string): ChangelogPart[] {
  const all = lines(markdown);
  const code = inCode(all);
  const parts: ChangelogPart[] = [];
  let rest: string[] = [];
  const flush = () => {
    const text = trimBlank(rest.join('\n'));
    if (text) parts.push({ human: false, markdown: text });
    rest = [];
  };
  let i = 0;
  while (i < all.length) {
    const note = code[i] ? null : TEAM_LINE.exec(all[i]);
    if (!note) {
      rest.push(all[i++]);
      continue;
    }
    flush();
    const quoted = [note[1]];
    for (i++; i < all.length && !code[i] && !TEAM_LINE.test(all[i]); i++) {
      const next = QUOTE_LINE.exec(all[i]);
      if (!next) break;
      quoted.push(next[1]);
    }
    const text = quoted.join('\n').trim();
    if (text) parts.push({ human: true, markdown: text });
  }
  flush();
  return parts;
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
    // A body that is nothing but an empty mark is still shown, as it is written.
    const parts = splitTeamNotes(body);
    found.push({
      date: m[1],
      title: m[2]?.trim() || null,
      body,
      parts: parts.length > 0 ? parts : [{ human: false, markdown: body }],
      human: parts.some((p) => p.human),
    });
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
