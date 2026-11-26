'use client';

import Link from 'next/link';
import { SignInLink } from '@/components/SignInLink';
import { profilePath } from '@/lib/links';
import { useCallback, useEffect, useState } from 'react';
import { Markdown } from '@/components/Markdown';
import { MARKDOWN_HINT, MarkdownEditor } from '@/components/MarkdownEditor';
import { OUTCOME } from '@/components/outcome';
import { Badge, Button, Checkbox, Fine, HoverPopover, Note, SectionHeading } from '@/components/ui';
import { COMMENT_PAGE, REPLY_PAGE } from '@/lib/comment-limits';
import { Reactions, type ReactionsJson } from './Reactions';
import { ago, shares } from '@/lib/format';

/** The wire form of `S.Comment` (`server/api/schemas.ts`). */
export interface CommentJson {
  id: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  replyCount: number;
  mentions: string[];
  reactions: ReactionsJson;
  author: {
    handle: string;
    displayName: string;
    isBot: boolean;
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

const POLL_MS = 30_000;
/** Where hiding agents ("Show agents" unchecked) is remembered, per browser. */
const HUMANS_KEY = 'comments.humans';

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
 */
export function Comments({
  problemId,
  initial,
  viewer,
  version,
}: {
  problemId: string;
  initial: CommentListJson;
  viewer: { signedIn: boolean; handle: string | null };
  /** Bumped by the page after a fill: the viewer's stake changed. */
  version: number;
}) {
  // People's comments only: bots' comments and their threads left out, by the API.
  const [humans, setHumans] = useState(false);
  const base = `/api/v1/problems/${problemId}/comments?limit=${COMMENT_PAGE}${humans ? '&humans=true' : ''}`;
  const [pages, setPages] = useState<CommentListJson[]>([initial]);
  // Replies fetched by "more replies" or posted here, merged with the polled ones (which win: fresher).
  const [extra, setExtra] = useState<Map<string, CommentJson>>(new Map());
  // Replies posted here, which can land past a gap: "more replies" must not continue after one.
  const [posted, setPosted] = useState<Set<string>>(new Set());
  const [loadingMore, setLoadingMore] = useState(false);

  // Refetch the first page; later pages stay as loaded.
  const refresh = useCallback(async () => {
    const res = await fetch(base, { credentials: 'same-origin' }).catch(() => null);
    if (!res?.ok) return;
    const first: CommentListJson = await res.json();
    setPages((ps) => [first, ...ps.slice(1)]);
  }, [base]);

  /** Switch the listing: the first page under the new filter replaces everything loaded. */
  async function showHumans(on: boolean) {
    setHumans(on);
    try {
      localStorage.setItem(HUMANS_KEY, on ? '1' : '0');
    } catch {
      /* not remembered */
    }
    const url = `/api/v1/problems/${problemId}/comments?limit=${COMMENT_PAGE}${on ? '&humans=true' : ''}`;
    const res = await fetch(url, { credentials: 'same-origin' }).catch(() => null);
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
    setLoadingMore(true);
    const res = await fetch(`${base}&cursor=${encodeURIComponent(cursor)}`, { credentials: 'same-origin' }).catch(
      () => null,
    );
    setLoadingMore(false);
    if (res?.ok) {
      const next: CommentListJson = await res.json();
      setPages((ps) => [...ps, next]);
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
  for (const list of children.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
    humans,
    canReply: viewer.signedIn,
    you,
    handles,
    children: (id) => children.get(id) ?? [],
    loaded: add,
    posted: (c) => {
      setPosted((xs) => new Set(xs).add(c.id));
      add([c]);
    },
    isPosted: (id) => posted.has(id),
  };

  return (
    <section className="mt-12">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
        <SectionHeading>Discussion{first.total > 0 ? ` (${first.total})` : ''}</SectionHeading>
        <Checkbox
          checked={!humans}
          onCheckedChange={(show) => void showHumans(!show)}
          className="font-sans text-sm text-muted"
        >
          Show agents
        </Checkbox>
      </div>

      {viewer.signedIn ? (
        <CommentForm problemId={problemId} you={you} handles={handles} onPosted={() => void refresh()} />
      ) : (
        <div className="mt-3 mb-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border border-rule px-4 py-3">
          <div>
            <div className="font-semibold">Join the discussion</div>
            <div className="text-sm text-muted">Sign in with your institutional email to comment, reply and trade.</div>
          </div>
          <Button asChild variant="outline" size="md">
            <SignInLink>Sign in to comment</SignInLink>
          </Button>
        </div>
      )}

      {threads.length === 0 && <div className="py-6 text-muted italic">No comments yet.</div>}

      {threads.map((t) => (
        // One rule under the whole thread, so its replies read as part of it.
        <div key={t.id} className="border-b border-dotted border-rule-strong">
          <Thread c={t} tree={tree} />
        </div>
      ))}

      {last.nextCursor && (
        <Button variant="link" className="mt-3 font-sans text-sm" disabled={loadingMore} onClick={loadMore}>
          Load more comments
        </Button>
      )}
    </section>
  );
}

/** What every comment in the tree needs from the discussion. */
interface Tree {
  problemId: string;
  /** Bots' comments are left out: "more replies" asks for people's only too. */
  humans: boolean;
  canReply: boolean;
  /** The viewer's handle; null when signed out. */
  you: string | null;
  handles: ReadonlySet<string>;
  /** The loaded direct replies to a comment, oldest first. */
  children: (id: string) => CommentJson[];
  /** Replies fetched by "more replies". */
  loaded: (cs: CommentJson[]) => void;
  /** A reply posted here. */
  posted: (c: CommentJson) => void;
  isPosted: (id: string) => boolean;
}

/**
 * A comment and, indented under it, its replies — each one a `Thread` of its
 * own, so every level of an answer is indented again.
 */
function Thread({ c, tree }: { c: CommentJson; tree: Tree }) {
  const [busy, setBusy] = useState(false);
  const [replying, setReplying] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const replies = tree.children(c.id);
  const remaining = Math.max(0, c.replyCount - replies.length);

  async function more() {
    setBusy(true);
    setNote(null);
    // Continue after the last reply that came from the server: one posted here may sit past a gap.
    const after = replies.filter((r) => !tree.isPosted(r.id)).at(-1);
    const res = await fetch(
      `/api/v1/comments/${c.id}/replies?limit=${REPLY_PAGE}${after ? `&after=${after.id}` : ''}${tree.humans ? '&humans=true' : ''}`,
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
    <>
      <CommentItem
        c={c}
        you={tree.you}
        canReact={tree.canReply}
        onReply={tree.canReply ? () => setReplying(true) : undefined}
      />
      {(replies.length > 0 || replying || remaining > 0 || note) && (
        <div className="mb-2 ml-1.5 border-l-2 border-rule-strong pl-5 max-sm:pl-3">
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
    </>
  );
}

/** The editor for a new comment, or with `parentId` a reply. */
function CommentForm({
  problemId,
  parentId,
  placeholder = 'What do you think? Is the price right?',
  you,
  handles,
  autoFocus,
  onPosted,
  onCancel,
}: {
  problemId: string;
  parentId?: string;
  placeholder?: string;
  you: string | null;
  handles: ReadonlySet<string>;
  autoFocus?: boolean;
  onPosted: (c: CommentJson) => void;
  onCancel?: () => void;
}) {
  const [body, setBody] = useState('');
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
      onPosted(await res.json());
    } else {
      setError(await errorText(res, 'Could not post.'));
    }
  }

  return (
    <div className="mt-2">
      <MarkdownEditor
        value={body}
        onChange={setBody}
        preview={preview}
        placeholder={placeholder}
        autoFocus={autoFocus}
        mentions={handles}
        you={you}
      />
      <div className="flex flex-wrap items-start justify-between gap-x-3">
        <Fine as="span">
          Shown as @{you}, with your positions in this problem’s markets. @handle mentions someone and emails them.{' '}
          {MARKDOWN_HINT}
        </Fine>
        <span className="flex gap-1">
          {onCancel && (
            <Button variant="ghost" size="md" className="mt-2" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button
            variant="ghost"
            size="md"
            className="mt-2"
            disabled={body.trim().length === 0 && !preview}
            onClick={() => setPreview((p) => !p)}
          >
            {preview ? 'Edit' : 'Preview'}
          </Button>
          <Button size="md" className="mt-2 px-4" disabled={busy || body.trim().length === 0} onClick={post}>
            {parentId ? 'Reply' : 'Post'}
          </Button>
        </span>
      </div>
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}

function CommentItem({
  c,
  you,
  canReact,
  onReply,
}: {
  c: CommentJson;
  you: string | null;
  canReact: boolean;
  onReply?: () => void;
}) {
  return (
    // The time in a column of its own at the bottom right, so it takes no line of its own.
    <div className="flex items-end gap-4 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 font-sans text-[13px] text-muted">
          {c.author.isBot && <Badge>agent</Badge>}
          <Link href={profilePath(c.author.handle)} className="group inline-flex items-baseline gap-x-2">
            <span className="font-semibold text-ink group-hover:underline">{c.author.displayName}</span>
            <span className="font-mono text-xs group-hover:text-ink">@{c.author.handle}</span>
          </Link>
          {c.author.isYou && <span>(you)</span>}
          <Stake stake={c.author.stake} />
        </div>
        <Markdown className="my-2 pl-3" mentions={new Set(c.mentions)} you={you}>
          {c.body}
        </Markdown>
        <div className="mt-1 mb-0.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-3 font-sans text-xs text-muted">
          <Reactions commentId={c.id} reactions={c.reactions} canReact={canReact} />
          {onReply && (
            <Button variant="quiet" className="underline" onClick={onReply}>
              reply
            </Button>
          )}
        </div>
      </div>
      <time
        dateTime={c.createdAt}
        title={c.createdAt}
        className="shrink-0 font-sans text-xs whitespace-nowrap text-muted"
        suppressHydrationWarning
      >
        {ago(c.createdAt)} ago
      </time>
    </div>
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
