'use client';

import { Clamped } from '@/components/Clamped';
import { ExactTime } from '@/components/ExactTime';
import { Check, Share } from 'lucide-react';
import Link from 'next/link';
import { AccountTick } from '@/components/AccountHandle';
import { SignInLink } from '@/components/SignInLink';
import { profilePath } from '@/lib/links';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Markdown } from '@/components/Markdown';
import { MarkdownEditor } from '@/components/MarkdownEditor';
import { useDraft } from '@/components/useDraft';
import { commentDraft, commentKey, saveDraft } from '@/lib/drafts';
import { OUTCOME } from '@/components/outcome';
import {
  Badge,
  Button,
  Checkbox,
  CopyButton,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Field,
  Fine,
  HoverPopover,
  Note,
  SearchInput,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  SortSelect,
  Textarea,
} from '@/components/ui';
import {
  COMMENT_PAGE,
  COMMENT_REMOVAL_REASON_MAX,
  COMMENT_SEARCH_MAX,
  REPLY_PAGE,
  type CommentSort,
} from '@/lib/comment-limits';
import { byOrder } from '@/lib/comment-order';
import { isOpen, withOpen, type Folds } from '@/lib/comment-fold';
import { scoreText, startsFolded, type CommentVote } from '@/lib/comment-votes';
import { Reactions, type ReactionsJson } from './Reactions';
import { Votes } from './Votes';
import { ago, shares } from '@/lib/format';
import { commentAnchor, commentPath } from '@/lib/paths';
import { refetchPages } from '@/lib/refetch-pages';
import { track } from '@/lib/track';

/** The wire form of `S.Comment` (`server/api/schemas.ts`). */
export interface CommentJson {
  id: string;
  url: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  replyCount: number;
  /** Written by an AI agent: an agent's account, or sent with an API key (#262). */
  agent: boolean;
  mentions: string[];
  reactions: ReactionsJson;
  /** Up votes minus down votes (#365); 0 on a removed comment. */
  score: number;
  /** The viewer's own vote: 1, -1, or 0 for none. */
  myVote: CommentVote;
  /** Removed by an admin (#314): a stub kept for its replies, with an empty body. */
  removed: boolean;
  author: {
    handle: string;
    displayName: string;
    url: string;
    isBot: boolean;
    /** The platform's own account, @qedmarket: the official tick (#78). */
    official: boolean;
    /** Banned by an admin (issue #80): the comment stays, marked so. */
    banned: boolean;
    isYou: boolean;
    /** Per market of the problem, named by its label: "NO @ by 31 Jan 2027". */
    stake: { marketId: string; market: string; outcome: 'yes' | 'no'; sharesMicro: string }[];
  };
}

/** The wire form of `S.CommentList`. */
export interface CommentListJson {
  comments: CommentJson[];
  replies: CommentJson[];
  nextCursor: string | null;
  total: number;
}

/** The wire form of `S.CommentThread`: a linked comment with the comments it answers and its replies. */
export interface CommentThreadJson {
  problemId: string;
  /** From the top-level comment down to its parent. */
  ancestors: CommentJson[];
  comment: CommentJson;
  replies: CommentJson[];
}

const POLL_MS = 30_000;
/** Where hiding agents ("Show agents" unchecked) is remembered, per browser. */
const HUMANS_KEY = 'comments.humans';

/** The discussion's orders (`COMMENT_SORTS`), as its menu names them. */
const SORT_LABELS: Record<CommentSort, string> = {
  relevant: 'Relevant',
  top: 'Top',
  new: 'Newest',
  old: 'Oldest',
  replies: 'Most replies',
};

/** The menu's order: the default first (issue #77). */
const SORT_MENU: CommentSort[] = ['relevant', 'top', 'new', 'old', 'replies'];

async function errorText(res: Response, fallback: string): Promise<string> {
  const e = await res.json().catch(() => null);
  if (e?.error?.code === 'rate_limited') return 'Too many requests. Wait a moment.';
  return e?.error?.message ?? fallback;
}

/**
 * A problem's discussion, ported from acceptodds without pseudonyms or
 * backings: each comment shows its author's name and handle, their current
 * stake in each of the problem's markets ("120 NO @ by 31 Jan 2027"), and a
 * bot badge. `@handle` mentions an account. It belongs to the problem, so it
 * outlives every market's due date.
 *
 * Replies nest, each level indented under the comment it answers. Never
 * read whole: top-level comments come {@link COMMENT_PAGE} at a time with a
 * preview of the replies under them (a flat list the tree is built from by
 * `parentId`), and "more replies" on any comment fetches its next
 * {@link REPLY_PAGE}, each with its own preview. The first page is polled.
 *
 * A link to a comment (`/comments/<id>`) opens the page with `linked` (issue
 * #37): the comment is highlighted where it is, or, when it is not on the
 * first page, shown first in a "Linked comment" block with the comments it
 * answers and its replies.
 */
type View = 'discussion' | 'activity' | 'holders' | 'mentioned';

export function Comments({
  problemId,
  initial,
  linked = null,
  viewer,
  version,
  activity,
  holders,
  mentioned,
}: {
  /** Every trade, shown in the Activity tab beside Discussion (#171). */
  activity?: React.ReactNode;
  /** Who holds the market in focus, in the Holders tab after Activity (#217). */
  holders?: React.ReactNode;
  /** The other problems' comments that link here, in the last tab, with their number. */
  mentioned?: { count: number; list: React.ReactNode };
  problemId: string;
  initial: CommentListJson;
  linked?: CommentThreadJson | null;
  /** `isAdmin`: sees the button that removes a comment (#314). The API checks again. */
  viewer: { signedIn: boolean; handle: string | null; isAdmin?: boolean };
  /** Bumped by the page after a fill: the viewer's stake changed. */
  version: number;
}) {
  // A comment written before signing in, for the box (#140's review).
  const keptComment = useDraft(viewer.signedIn ? commentKey(problemId) : null, commentDraft);
  // People's comments only: bots' comments and their threads left out, by the API.
  const [humans, setHumans] = useState(false);
  const [view, setView] = useState<View>('discussion');
  // `sort` is the order chosen in the menu; `shown` the order the pages on screen are in, which
  // a response checks against when it lands: one fetched for another order (a poll, "load
  // more", an earlier choice) is dropped.
  const [sort, setSort] = useState<CommentSort>('relevant');
  const shown = useRef<CommentSort>('relevant');
  // The words searched for (issue #77), read by every request; empty: the whole discussion.
  const searched = useRef('');
  const [searchText, setSearchText] = useState('');
  const [searching, setSearching] = useState('');
  const choice = useRef(0);
  const [sorting, setSorting] = useState(false);
  const [sortError, setSortError] = useState<string | null>(null);
  const [pages, setPages] = useState<CommentListJson[]>([initial]);
  const loaded = useRef(1);
  useEffect(() => {
    loaded.current = pages.length;
  }, [pages.length]);
  // Replies fetched by "more replies" or posted here, merged with the polled ones (which win: fresher).
  // A linked comment's replies start here: they are the first under it, as a preview's are.
  const [extra, setExtra] = useState<Map<string, CommentJson>>(
    () => new Map((linked?.replies ?? []).map((c) => [c.id, c])),
  );
  const focus = linked?.comment.id ?? null;
  // Whether the linked comment is in the first page as rendered: then it is highlighted there,
  // else shown first in a block of its own. Decided once, so the page doesn't jump on a poll.
  const [inPlace] = useState(
    () => focus !== null && [...initial.comments, ...initial.replies].some((c) => c.id === focus),
  );
  useEffect(() => {
    if (focus) document.getElementById(commentAnchor(focus))?.scrollIntoView({ block: 'center' });
  }, [focus]);
  // Replies posted here, which can land past a gap: "more replies" must not continue after one.
  const [posted, setPosted] = useState<Set<string>>(new Set());
  // Comments an admin removed here (#314): shown removed at once, until the next poll leaves them out.
  const [removedHere, setRemovedHere] = useState<Set<string>>(new Set());
  // The comments a person folded or showed by hand (#365), each with its own flag: kept here, not in the comment,
  // so a poll, a re-sort or another page of replies never loses it.
  const [folds, setFolds] = useState<Folds>(() => new Map());
  const [loadingMore, setLoadingMore] = useState(false);
  const listUrl = useCallback(
    (order: CommentSort, people: boolean, cursor?: string) =>
      `/api/v1/problems/${problemId}/comments?limit=${COMMENT_PAGE}&sort=${order}${people ? '&humans=true' : ''}${
        searched.current ? `&q=${encodeURIComponent(searched.current)}` : ''
      }${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    [problemId],
  );
  const pageUrl = useCallback(
    (order: CommentSort, cursor?: string) => listUrl(order, humans, cursor),
    [listUrl, humans],
  );

  // Another order starts again from its first page. The menu shows the choice at once; the
  // comments change once it has loaded, and if it can't, the menu goes back and says why.
  const sortBy = useCallback(
    async (next: CommentSort) => {
      const asked = ++choice.current;
      setSort(next);
      setSorting(true);
      setSortError(null);
      const res = await fetch(pageUrl(next), { credentials: 'same-origin' }).catch(() => null);
      const first: CommentListJson | null = res?.ok ? await res.json().catch(() => null) : null;
      if (asked !== choice.current) return;
      setSorting(false);
      if (!first) {
        setSort(shown.current);
        setSortError(res ? await errorText(res, 'Could not sort the discussion.') : 'Could not reach the server.');
        return;
      }
      shown.current = next;
      setPages([first]);
    },
    [pageUrl],
  );

  // Refetch every loaded page in a row from the first (`refetchPages`), so nothing that moved
  // between pages drops out of sight; a page loaded meanwhile by "load more" stays at the end.
  const refresh = useCallback(async () => {
    const order = shown.current;
    const count = loaded.current;
    const fresh = await refetchPages<CommentListJson>(async (cursor) => {
      const res = await fetch(pageUrl(order, cursor), { credentials: 'same-origin' }).catch(() => null);
      return res?.ok ? res.json().catch(() => null) : null;
    }, count);
    if (!fresh || order !== shown.current) return;
    setPages((ps) => [...fresh, ...ps.slice(count)]);
  }, [pageUrl]);

  // A new comment shows at the top of the newest first; in another order it could land out of sight.
  const afterPosting = useCallback(() => void (shown.current === 'new' ? refresh() : sortBy('new')), [refresh, sortBy]);

  /** Switch the listing: the first page under the new filter replaces everything loaded. */
  async function showHumans(on: boolean) {
    setHumans(on);
    try {
      localStorage.setItem(HUMANS_KEY, on ? '1' : '0');
    } catch {
      /* not remembered */
    }
    const res = await fetch(listUrl(shown.current, on), { credentials: 'same-origin' }).catch(() => null);
    if (!res?.ok) return;
    const first: CommentListJson = await res.json();
    setPages([first]);
    setExtra(new Map());
    setPosted(new Set());
  }

  // The choice is remembered in this browser; the page itself always renders everyone's first.
  useEffect(() => {
    let saved = false;
    try {
      saved = localStorage.getItem(HUMANS_KEY) === '1';
    } catch {
      /* no storage: everyone's */
    }
    if (!saved) return;
    const t = setTimeout(() => void showHumans(true), 0);
    return () => clearTimeout(t);
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => {
    if (version === 0) return;
    const t = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(t);
  }, [version, refresh]);

  async function loadMore() {
    const cursor = pages[pages.length - 1]?.nextCursor;
    if (!cursor) return;
    const order = shown.current;
    setLoadingMore(true);
    const res = await fetch(pageUrl(order, cursor), { credentials: 'same-origin' }).catch(() => null);
    setLoadingMore(false);
    if (res?.ok) {
      const next: CommentListJson = await res.json();
      if (order === shown.current) setPages((ps) => [...ps, next]);
    }
  }

  const first = pages[0];
  const last = pages[pages.length - 1];
  // A comment can move from page 1 to page 2 between polls: show it once.
  const seen = new Set<string>();
  const threads = pages.flatMap((p) => p.comments).filter((c) => !seen.has(c.id) && seen.add(c.id));

  const known = new Map(extra);
  for (const p of pages) for (const c of [...p.comments, ...p.replies]) known.set(c.id, c);
  const children = new Map<string, CommentJson[]>();
  for (const c of known.values()) {
    if (c.parentId) children.set(c.parentId, [...(children.get(c.parentId) ?? []), c]);
  }
  // Replies in the order the discussion is sorted by, at every level (#78, #197), as the server orders them.
  for (const list of children.values()) list.sort(byOrder(sort));
  const add = (cs: CommentJson[]) =>
    setExtra((m) => {
      const next = new Map(m);
      for (const c of cs) next.set(c.id, c);
      return next;
    });

  const you = viewer.handle;
  // Every handle on the page: what a mention typed in the editor can be previewed against.
  const handles = new Set([...known.values()].flatMap((c) => [c.author.handle, ...c.mentions]));

  const tree: Tree = {
    problemId,
    focus,
    anchored: inPlace,
    humans,
    canReply: viewer.signedIn,
    you,
    handles,
    children: (id) => children.get(id) ?? [],
    order: () => shown.current,
    loaded: add,
    posted: (c) => {
      setPosted((xs) => new Set(xs).add(c.id));
      add([c]);
    },
    isPosted: (id) => posted.has(id),
    isAdmin: viewer.isAdmin === true,
    wasRemoved: (id) => removedHere.has(id),
    folds,
    fold: (id, open) => setFolds((f) => withOpen(f, id, open)),
    removed: (id) => {
      setRemovedHere((xs) => new Set(xs).add(id));
      void refresh();
    },
  };

  return (
    <Tabs
      id="discussion"
      value={view}
      onValueChange={(v) => {
        setView(v as View);
        track('problem_tab', { tab: v as View });
      }}
      className="mt-12"
      asChild
    >
      <section>
        <div className="mb-3">
          {/* Two headings side by side, the one shown in ink (#171, after Polymarket's). */}
          <TabsList aria-label="Discussion, activity, holders or mentions" className="flex-wrap gap-x-5">
            <TabsTrigger value="discussion" className={HEADING_TAB}>
              Discussion{first.total > 0 ? ` (${first.total})` : ''}
            </TabsTrigger>
            {activity && (
              <TabsTrigger value="activity" className={HEADING_TAB}>
                Activity
              </TabsTrigger>
            )}
            {holders && (
              <TabsTrigger value="holders" className={HEADING_TAB}>
                Holders
              </TabsTrigger>
            )}
            {mentioned && (
              <TabsTrigger value="mentioned" className={HEADING_TAB}>
                Mentioned in ({mentioned.count})
              </TabsTrigger>
            )}
          </TabsList>
        </div>
        {/* Both stay mounted, so switching keeps a draft, a sort and the trades loaded. */}
        <TabsContent value="discussion" forceMount className="data-[state=inactive]:hidden">
          <CommentForm
            key={keptComment === null ? 'new' : 'kept'}
            kept={keptComment}
            problemId={problemId}
            you={you}
            handles={handles}
            onPosted={afterPosting}
            signedOut={!viewer.signedIn}
          />

          {/* Search, Sort and Show agents under the comment box, at one height on one line (#158, #171). */}
          <div className="mt-4 mb-2 flex flex-wrap items-center gap-x-4 gap-y-2">
            <form
              role="search"
              className="flex"
              onSubmit={(e) => {
                e.preventDefault();
                searched.current = searchText.trim();
                setSearching(searched.current);
                track('comments_searched');
                void sortBy(shown.current);
              }}
            >
              <SearchInput
                live="submit"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                maxLength={COMMENT_SEARCH_MAX}
                placeholder="Search comments"
                aria-label="Search comments"
                className="h-8 w-56 py-0 text-sm max-sm:h-10 max-sm:w-full"
              />
            </form>
            {(first.total > 1 || searching) && (
              <SortSelect
                selectClassName="h-8 max-sm:h-10"
                value={sort}
                aria-busy={sorting}
                // Shows a change at once; sorts once it is a choice (`ui/NativeSelect`), not on each arrow key.
                onChange={(e) => setSort(e.target.value as CommentSort)}
                onChoose={(value) => {
                  track('comments_sorted', { target: value });
                  void sortBy(value as CommentSort);
                }}
              >
                {SORT_MENU.map((s) => (
                  <option key={s} value={s}>
                    {SORT_LABELS[s]}
                  </option>
                ))}
              </SortSelect>
            )}
            <Checkbox
              checked={!humans}
              onCheckedChange={(show) => {
                track('comments_agents_toggled', { on: show === true });
                void showHumans(!show);
              }}
              className="h-8 border border-rule bg-white px-2.5 font-sans text-sm text-muted max-sm:h-10"
            >
              Show agents
            </Checkbox>
          </div>
          {sortError && <Note ok={false}>{sortError}</Note>}
          {searching && (
            <p className="mb-2 font-sans text-[13px] text-muted">
              {first.total} {first.total === 1 ? 'comment contains' : 'comments contain'} “{searching}”.{' '}
              <Button
                type="button"
                variant="link"
                onClick={() => {
                  searched.current = '';
                  setSearchText('');
                  setSearching('');
                  void sortBy(shown.current);
                }}
              >
                clear
              </Button>
            </p>
          )}

          {linked && !inPlace && <LinkedThread linked={linked} tree={{ ...tree, anchored: true }} />}

          {threads.length === 0 && <div className="py-6 text-muted italic">No comments yet.</div>}

          <div aria-busy={sorting} className={sorting ? 'opacity-60 transition-opacity' : undefined}>
            {threads.map((t) => (
              // One rule under the whole thread, so its replies read as part of it.
              <div key={t.id} className="border-b border-dotted border-rule-strong">
                <Thread c={t} tree={tree} />
              </div>
            ))}
          </div>

          {last.nextCursor && (
            <Button variant="link" className="mt-3 font-sans text-sm" disabled={loadingMore} onClick={loadMore}>
              Load more comments
            </Button>
          )}
        </TabsContent>
        {activity && (
          <TabsContent value="activity" forceMount className="data-[state=inactive]:hidden">
            {activity}
          </TabsContent>
        )}
        {holders && (
          <TabsContent value="holders" forceMount className="data-[state=inactive]:hidden">
            {holders}
          </TabsContent>
        )}
        {mentioned && (
          <TabsContent value="mentioned" forceMount className="data-[state=inactive]:hidden">
            {mentioned.list}
          </TabsContent>
        )}
      </section>
    </Tabs>
  );
}

/** A tab set as a section's heading: serif small caps, faint until chosen. */
const HEADING_TAB =
  'border-0 p-0 whitespace-nowrap font-serif text-lg leading-snug [font-variant-caps:small-caps] text-faint hover:text-ink data-[state=active]:bg-transparent data-[state=active]:text-ink';

/** What every comment in the tree needs from the discussion. */
interface Tree {
  problemId: string;
  /** The linked comment, highlighted wherever it shows. */
  focus: string | null;
  /** Whether this tree holds the linked comment's anchor (only one place on the page does). */
  anchored: boolean;
  /** Bots' comments are left out: "more replies" asks for people's only too. */
  humans: boolean;
  canReply: boolean;
  /** The viewer's handle; null when signed out. */
  you: string | null;
  handles: ReadonlySet<string>;
  /** The loaded direct replies to a comment, in the order the discussion is sorted by. */
  children: (id: string) => CommentJson[];
  /** The order the pages on screen are in, which "more replies" asks for too (#197). */
  order: () => CommentSort;
  /** Replies fetched by "more replies". */
  loaded: (cs: CommentJson[]) => void;
  /** A reply posted here. */
  posted: (c: CommentJson) => void;
  isPosted: (id: string) => boolean;
  /** Sees the button that removes a comment (#314). */
  isAdmin: boolean;
  /** Removed here by the viewer, an admin, since the last poll. */
  wasRemoved: (id: string) => boolean;
  /** A comment the viewer, an admin, just removed. */
  removed: (id: string) => void;
  /** The comments folded or shown by hand, by id (`comment-fold.ts`). */
  folds: Folds;
  /** A person folds (`open` false) or shows one comment. */
  fold: (id: string, open: boolean) => void;
}

/** Whether the linked comment is this one or somewhere under it: a link must open on it, never on a fold. */
function holdsFocus(id: string, tree: Tree, depth = 0): boolean {
  if (tree.focus === null || depth > 50) return false;
  return id === tree.focus || tree.children(id).some((r) => holdsFocus(r.id, tree, depth + 1));
}

/**
 * A comment and, indented under it, its replies — each one a `Thread` of its
 * own, so every level of an answer is indented again.
 *
 * Each is a plain `<details>` (#365): "[–]" folds the comment and everything under it into one line, with its
 * author, score and "N replies" and a "show" to open it again, and works before any script has loaded. The "[–]" sits
 * at the comment's top left, where the "[+]" of the folded line is, so folding and showing are one place. Each
 * comment has its own flag (`comment-fold.ts`) and the replies' `<details>` are inside their parent's: folding a
 * comment hides its whole thread, folding a reply folds only that reply's, and showing the parent again leaves
 * every reply as it was. The state is the page's own: not saved, and a poll never changes it. Only its start is
 * decided here: a comment with a very low score (`startsFolded`) starts folded, unless a link opened the page on
 * it or on a reply to it.
 */
function Thread({ c, tree }: { c: CommentJson; tree: Tree }) {
  const [busy, setBusy] = useState(false);
  const [replying, setReplying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // How it starts is decided once, as it first shows; after that only the person's choice counts.
  const [startsOpen] = useState(() => !startsFolded(c.score, c.removed) || holdsFocus(c.id, tree));
  const open = isOpen(tree.folds, c.id, startsOpen);

  const replies = tree.children(c.id);
  const remaining = Math.max(0, c.replyCount - replies.length);
  const removed = c.removed || tree.wasRemoved(c.id);
  // The control's name: what folding it would hide, or, folded, what the one line shows.
  const withReplies = c.replyCount > 0 ? ' and its replies' : '';
  const facts = [
    removed ? null : `${scoreText(c.score)} ${Math.abs(c.score) === 1 ? 'point' : 'points'}`,
    c.replyCount > 0 ? (c.replyCount === 1 ? '1 reply' : `${c.replyCount} replies`) : null,
  ]
    .filter(Boolean)
    .join(', ');

  async function more() {
    setBusy(true);
    setNote(null);
    // Continue after the last reply that came from the server: one posted here may sit past a gap.
    const after = replies.filter((r) => !tree.isPosted(r.id)).at(-1);
    const res = await fetch(
      `/api/v1/comments/${c.id}/replies?limit=${REPLY_PAGE}&sort=${tree.order()}${after ? `&after=${after.id}` : ''}${tree.humans ? '&humans=true' : ''}`,
      {
        credentials: 'same-origin',
      },
    );
    setBusy(false);
    if (!res.ok) return setNote(await errorText(res, 'Could not load replies.'));
    const page: { replies: CommentJson[] } = await res.json();
    tree.loaded(page.replies);
  }

  return (
    <details
      open={open}
      // The browser toggles it; the flag follows. Set from here (the thread line), the event finds it already so.
      onToggle={(e) => {
        if (e.currentTarget.open !== open) tree.fold(c.id, e.currentTarget.open);
      }}
      className="group/fold relative"
    >
      {/* First in the thread, so first in the tab order and for a reader. */}
      <summary
        aria-label={
          open
            ? `Fold the comment by @${c.author.handle}${withReplies}`
            : `Show the comment by @${c.author.handle}${withReplies}${facts ? ` (${facts})` : ''}`
        }
        aria-expanded={open}
        title={open ? 'Fold this comment and its replies' : 'Show this comment and its replies'}
        className={cn(
          'cursor-pointer list-none font-sans text-xs text-muted select-none hover:text-ink [&::-webkit-details-marker]:hidden',
          // Folded: one line, the [+] first. Open: only the [–], at the same spot on the comment's top left, on
          // the author's line (`CommentItem` leaves room), a click target of 30 x 32 px, as large as before.
          'block pt-2.5 pb-1.5 group-open/fold:absolute group-open/fold:top-0 group-open/fold:left-0 group-open/fold:z-10 group-open/fold:pr-2',
        )}
      >
        <span className="hidden group-open/fold:inline">
          <span aria-hidden="true" className="font-mono">
            [–]
          </span>
        </span>
        <span className="group-open/fold:hidden">
          <span aria-hidden="true" className="font-mono">
            [+]
          </span>{' '}
          <bdi className="font-semibold text-ink">{c.author.displayName}</bdi>{' '}
          <span className="font-mono">@{c.author.handle}</span>
          {!removed && (
            <>
              {' · '}
              {scoreText(c.score)} {Math.abs(c.score) === 1 ? 'point' : 'points'}
            </>
          )}
          {c.replyCount > 0 && <> · {c.replyCount === 1 ? '1 reply' : `${c.replyCount} replies`}</>}
          {' · '}
          <span className="underline">show</span>
        </span>
      </summary>
      <CommentItem
        c={c}
        foldable
        highlight={tree.focus === c.id}
        anchor={tree.focus === c.id && tree.anchored}
        you={tree.you}
        canReact={tree.canReply}
        removed={removed}
        onRemoved={tree.isAdmin ? () => tree.removed(c.id) : undefined}
        onReply={
          tree.canReply && !removed
            ? () => {
                track('reply_opened');
                setReplying(true);
              }
            : undefined
        }
      />
      {(replies.length > 0 || replying || remaining > 0 || note) && (
        <div className="relative mb-2 ml-1.5 pl-5 max-sm:pl-3">
          {/* The thread line: a click folds this comment and the replies under it, as the [–] does. */}
          <button
            type="button"
            aria-label={`Fold the comment by @${c.author.handle} and its replies`}
            title="Fold this thread"
            onClick={() => {
              tree.fold(c.id, false);
              track('thread_folded');
            }}
            className="group absolute inset-y-0 -left-1.5 w-3.5 cursor-pointer focus-visible:outline-1 focus-visible:outline-ink"
          >
            <span className="absolute inset-y-0 left-1.5 w-0.5 bg-rule-strong group-hover:bg-ink" />
          </button>
          {replies.map((r) => (
            <Thread key={r.id} c={r} tree={tree} />
          ))}
          {remaining > 0 && (
            <Button variant="quiet" className="py-1.5 font-sans text-xs underline" disabled={busy} onClick={more}>
              {remaining === 1 ? '1 more reply' : `${remaining} more replies`}
            </Button>
          )}
          {note && <Note ok={false}>{note}</Note>}
          {replying && (
            <div className="py-2">
              <CommentForm
                problemId={tree.problemId}
                parentId={c.id}
                placeholder={`Reply to @${c.author.handle}`}
                you={tree.you}
                handles={tree.handles}
                autoFocus
                onPosted={(r) => {
                  tree.posted(r);
                  setReplying(false);
                }}
                onCancel={() => setReplying(false)}
              />
            </div>
          )}
        </div>
      )}
    </details>
  );
}

/** The editor for a new comment, or with `parentId` a reply. */
export function CommentForm({
  problemId,
  parentId,
  placeholder = 'What do you think? Is the price right?',
  you,
  handles,
  autoFocus,
  onPosted,
  onCancel,
  signedOut = false,
  kept = null,
}: {
  problemId: string;
  parentId?: string;
  placeholder?: string;
  you: string | null;
  handles: ReadonlySet<string>;
  autoFocus?: boolean;
  onPosted: (c: CommentJson) => void;
  onCancel?: () => void;
  /** Signed out: it can be written, and "Sign in to post" keeps it in this browser until they are back (#140). */
  signedOut?: boolean;
  /** A comment written before signing in (`useDraft`), back in the box to be posted or not; never posted by itself. */
  kept?: string | null;
}) {
  const [body, setBody] = useState(kept ?? '');
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function post() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/v1/problems/${problemId}/comments`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body, parentId }),
    });
    setBusy(false);
    if (res.ok) {
      setBody('');
      setPreview(false);
      track('comment_posted', { target: parentId ? 'reply' : 'comment' });
      onPosted(await res.json());
    } else {
      const text = await errorText(res, 'Could not post.');
      track('comment_refused', { reason: String(res.status) });
      setError(text);
    }
  }

  return (
    <div className="mt-2">
      {/* The buttons sit beside the box, at its foot; on a phone they drop under it. */}
      <div className="flex items-end gap-2 max-sm:flex-col max-sm:items-stretch">
        <div className="min-w-0 flex-1">
          <MarkdownEditor
            value={body}
            onChange={setBody}
            preview={preview}
            onPreviewChange={(on) => {
              if (on) track('comment_previewed');
              setPreview(on);
            }}
            // Says what it takes, in place of the Markdown mark beside it (#158, #171).
            placeholder={`${placeholder} (Markdown supported)`}
            autoFocus={autoFocus}
            mentions={handles}
            you={you}
          />
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          <span className="flex justify-end gap-1">
            {onCancel && (
              <Button variant="ghost" size="md" disabled={busy} onClick={onCancel}>
                Cancel
              </Button>
            )}
            {signedOut ? (
              <Button asChild size="md" className="px-4">
                <SignInLink
                  onClick={() => {
                    if (body.trim()) saveDraft(commentKey(problemId), { body });
                  }}
                >
                  Sign in to post
                </SignInLink>
              </Button>
            ) : (
              <Button size="md" className="px-4" disabled={busy || body.trim().length === 0} onClick={post}>
                {parentId ? 'Reply' : 'Post'}
              </Button>
            )}
          </span>
        </div>
      </div>
      {signedOut && (
        <Fine>
          Sign in with your institutional email to comment, reply and trade. What you wrote is kept in this browser and
          is back in the box when you return; nothing is posted until you press Post.
        </Fine>
      )}
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}

/**
 * A linked comment that is not on the discussion's first page, shown above it
 * (issue #37): the comments it answers, each indented under the last, then
 * the comment, highlighted, with its replies. The answered comments' other
 * replies are left to the discussion below.
 */
function LinkedThread({ linked, tree }: { linked: CommentThreadJson; tree: Tree }) {
  const level = (i: number): ReactNode =>
    i === linked.ancestors.length ? (
      <Thread c={linked.comment} tree={tree} />
    ) : (
      <>
        <CommentItem
          c={linked.ancestors[i]}
          you={tree.you}
          canReact={tree.canReply}
          removed={linked.ancestors[i].removed || tree.wasRemoved(linked.ancestors[i].id)}
          onRemoved={tree.isAdmin ? () => tree.removed(linked.ancestors[i].id) : undefined}
        />
        <div className="mb-2 ml-1.5 border-l-2 border-rule-strong pl-5 max-sm:pl-3">{level(i + 1)}</div>
      </>
    );
  return (
    <section aria-label="Linked comment" className="mt-3 mb-6">
      <div className="mb-1 font-sans text-xs text-muted">Linked comment</div>
      <div className="border-y border-dotted border-rule-strong">{level(0)}</div>
    </section>
  );
}

function CommentItem({
  c,
  foldable = false,
  highlight = false,
  anchor = false,
  you,
  canReact,
  removed = c.removed,
  onRemoved,
  onReply,
}: {
  c: CommentJson;
  /** A thread's own comment: the [–] that folds it sits on its author's line, at the left (`Thread`). */
  foldable?: boolean;
  /** The comment a link opened the page on. */
  highlight?: boolean;
  /** Carries the id the link's `#comment-<id>` scrolls to. */
  anchor?: boolean;
  you: string | null;
  canReact: boolean;
  /** Removed by an admin (#314): only a stub shows, so its replies keep their place. */
  removed?: boolean;
  /** The viewer is an admin: a button removes the comment, and this runs once it is. */
  onRemoved?: () => void;
  onReply?: () => void;
}) {
  return (
    // The time in a column of its own at the bottom right, so it takes no line of its own.
    <div
      id={anchor ? commentAnchor(c.id) : undefined}
      data-highlighted={highlight || undefined}
      className={cn('flex items-end gap-4 py-2.5', highlight && '-mx-2 scroll-mt-16 px-2 ring-2 ring-accent/50')}
    >
      <div className="min-w-0 flex-1">
        {/* Left padding: the [–] of a foldable comment sits there, where the folded line has its [+] (`Thread`). */}
        <div
          className={cn('flex flex-wrap items-baseline gap-x-2 font-sans text-[13px] text-muted', foldable && 'pl-9')}
        >
          {c.agent && <Badge>agent</Badge>}
          <Link href={profilePath(c.author.handle)} className="group inline-flex items-baseline gap-x-2">
            <bdi className="font-semibold text-ink group-hover:underline">{c.author.displayName}</bdi>
            <AccountTick official={c.author.official} className="-ml-1" />
            <span className="font-mono text-xs group-hover:text-ink">@{c.author.handle}</span>
          </Link>
          {c.author.banned && <Badge tone="down">banned</Badge>}
          {c.author.isYou && <span>(you)</span>}
          {!removed && <Stake stake={c.author.stake} />}
        </div>
        {removed ? (
          <p className="my-2 pl-3 font-sans text-sm text-muted italic">Removed by an admin.</p>
        ) : (
          /* Folded above a set height (#206): one comment can't make the page endless for everyone. */
          <Clamped className="my-2 pl-3">
            <Markdown mentions={new Set(c.mentions)} you={you}>
              {c.body}
            </Markdown>
          </Clamped>
        )}
        <div className="mt-1 mb-0.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-3 font-sans text-xs text-muted">
          {!removed && (
            <Votes commentId={c.id} score={c.score} myVote={c.myVote} canVote={canReact} own={c.author.isYou} />
          )}
          {!removed && <Reactions commentId={c.id} reactions={c.reactions} canReact={canReact} />}
          {onReply && (
            <Button variant="quiet" className="underline max-sm:-my-2 max-sm:py-2" onClick={onReply}>
              reply
            </Button>
          )}
          {/* Its page, to share or to paste into another discussion, where it counts as a link to this problem. */}
          <CopyButton
            variant="quiet"
            className="hover:text-ink max-sm:-my-2.5 max-sm:p-2.5"
            value={c.url}
            label={<Share aria-hidden="true" strokeWidth={1.75} className="size-3.5" />}
            copiedLabel={<Check aria-hidden="true" strokeWidth={1.75} className="size-3.5 text-up" />}
            copiedText="Link copied"
            aria-label="Copy a link to this comment"
            failedText="Could not copy: the comment’s time links to its page."
            title="Copy a link to this comment"
            onCopied={() => track('comment_link_copied')}
          />
          {onRemoved && !removed && <RemoveComment c={c} onRemoved={onRemoved} />}
        </div>
      </div>
      <Link
        href={commentPath(c.id)}
        className="shrink-0 font-sans text-xs whitespace-nowrap text-muted hover:underline"
      >
        <ExactTime at={c.createdAt} focusable={false}>
          {ago(c.createdAt)} ago
        </ExactTime>
      </Link>
    </div>
  );
}

/**
 * An admin's button that removes a comment (#314), asking for the reason first:
 * `DELETE /api/v1/admin/comments/{id}`. Shown to admins only; the API checks again.
 */
function RemoveComment({ c, onRemoved }: { c: CommentJson; onRemoved: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/v1/admin/comments/${c.id}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
    }).catch(() => null);
    setBusy(false);
    if (!res) return setError('Could not reach the server.');
    if (!res.ok) return setError(await errorText(res, 'Could not remove the comment.'));
    setOpen(false);
    setReason('');
    onRemoved();
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="quiet" className="text-down underline">
          remove
        </Button>
      </DialogTrigger>
      <DialogContent closedby="closerequest" sheet={false}>
        <DialogTitle className="mb-1 pr-8 font-serif text-lg font-normal">
          Remove the comment by @{c.author.handle}?
        </DialogTitle>
        <p className="text-muted">
          Everyone then sees “Removed by an admin.” in its place, and its replies stay. Its text is kept for the record
          but never shown again. This can’t be undone.
        </p>
        <Field label="Reason (for the record; never shown in public)">
          <Textarea
            data-autofocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={COMMENT_REMOVAL_REASON_MAX}
            className="mt-1 w-full"
          />
        </Field>
        {error && (
          <Note ok={false} className="mt-2">
            {error}
          </Note>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost" size="md">
              Cancel
            </Button>
          </DialogClose>
          <Button size="md" className="bg-down" disabled={busy || !reason.trim()} onClick={() => void remove()}>
            Remove
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

type StakeJson = CommentJson['author']['stake'][number];

/** "38 NO @ by 26 Nov 2027". */
function Position({ s }: { s: StakeJson }) {
  return (
    <>
      <span className="font-mono text-ink">{shares(s.sharesMicro, 1)}</span>{' '}
      <span className={OUTCOME[s.outcome].text}>{s.outcome.toUpperCase()}</span>{' '}
      <span className="whitespace-nowrap">@ {s.market}</span>
    </>
  );
}

/**
 * The author's positions in the problem's markets, kept to one short line: the
 * soonest due, and "+3" for the rest, which a hover (or a tap) lists in full.
 */
function Stake({ stake }: { stake: StakeJson[] }) {
  if (stake.length === 0) return <span>no position</span>;
  if (stake.length === 1)
    return (
      <span>
        holding <Position s={stake[0]} />
      </span>
    );
  return (
    <span>
      holding{' '}
      <HoverPopover
        trigger={
          <>
            <Position s={stake[0]} /> <span className="text-ink">+{stake.length - 1}</span>
          </>
        }
      >
        <div className="mb-1.5 text-xs text-muted">Positions in this problem’s markets</div>
        <ul className="space-y-0.5 text-[13px] text-muted">
          {stake.map((s) => (
            <li key={`${s.marketId}:${s.outcome}`}>
              <Position s={s} />
            </li>
          ))}
        </ul>
      </HoverPopover>
    </span>
  );
}
