'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Markdown } from '@/components/Markdown';
import { MARKDOWN_HINT, MarkdownEditor } from '@/components/MarkdownEditor';
import { OUTCOME, ui } from '@/components/ui';
import { COMMENT_PAGE, REPLY_PAGE } from '@/lib/comment-limits';
import { ago, shares } from '@/lib/format';

/** The wire form of `S.Comment` (`server/api/schemas.ts`). */
export interface CommentJson {
  id: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  replyCount: number;
  mentions: string[];
  author: {
    handle: string;
    displayName: string;
    isBot: boolean;
    isYou: boolean;
    stake: { outcome: 'yes' | 'no'; sharesMicro: string }[];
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

async function errorText(res: Response, fallback: string): Promise<string> {
  const e = await res.json().catch(() => null);
  if (e?.error?.code === 'rate_limited') return 'Too many requests. Wait a moment.';
  return e?.error?.message ?? fallback;
}

/**
 * The discussion under a market, ported from acceptodds without pseudonyms
 * or backings: each comment shows its author's name and handle, their
 * current stake here, and a bot badge. `@handle` mentions an account.
 *
 * Replies nest, each level indented under the comment it answers. Never
 * read whole: top-level comments come {@link COMMENT_PAGE} at a time with a
 * preview of the replies under them (a flat list the tree is built from by
 * `parentId`), and "more replies" on any comment fetches its next
 * {@link REPLY_PAGE}, each with its own preview. The first page is polled.
 */
export function Comments({
  marketId,
  initial,
  viewer,
  version,
}: {
  marketId: string;
  initial: CommentListJson;
  viewer: { signedIn: boolean; handle: string | null };
  /** Bumped by the page after a fill: the viewer's stake changed. */
  version: number;
}) {
  const base = `/api/v1/markets/${marketId}/comments?limit=${COMMENT_PAGE}`;
  const [pages, setPages] = useState<CommentListJson[]>([initial]);
  const [loadingMore, setLoadingMore] = useState(false);

  // Refetch the first page; later pages stay as loaded.
  const refresh = useCallback(async () => {
    const res = await fetch(base, { credentials: 'same-origin' }).catch(() => null);
    if (!res?.ok) return;
    const first: CommentListJson = await res.json();
    setPages((ps) => [first, ...ps.slice(1)]);
  }, [base]);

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

  // Replies fetched by "more replies" or posted here, merged with the polled ones (which win: fresher).
  const [extra, setExtra] = useState<Map<string, CommentJson>>(new Map());
  // Replies posted here, which can land past a gap: "more replies" must not continue after one.
  const [posted, setPosted] = useState<Set<string>>(new Set());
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
    marketId,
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
      <h3 className={`${ui.section} mb-2`}>Discussion{first.total > 0 ? ` (${first.total})` : ''}</h3>

      {viewer.signedIn ? (
        <CommentForm marketId={marketId} you={you} handles={handles} onPosted={() => void refresh()} />
      ) : (
        <div className={ui.fine}>
          <Link href="/sign-in" className="underline">
            Sign in
          </Link>{' '}
          to comment.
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
        <button
          type="button"
          className={`${ui.linkBtn} mt-3 font-sans text-sm`}
          disabled={loadingMore}
          onClick={loadMore}
        >
          Load more comments
        </button>
      )}
    </section>
  );
}

/** What every comment in the tree needs from the discussion. */
interface Tree {
  marketId: string;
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
      `/api/v1/comments/${c.id}/replies?limit=${REPLY_PAGE}${after ? `&after=${after.id}` : ''}`,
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
      <CommentItem c={c} you={tree.you} onReply={tree.canReply ? () => setReplying(true) : undefined} />
      {(replies.length > 0 || replying || remaining > 0 || note) && (
        <div className="mb-2 ml-1.5 border-l-2 border-rule-strong pl-5 max-sm:pl-3">
          {replies.map((r) => (
            <Thread key={r.id} c={r} tree={tree} />
          ))}
          {remaining > 0 && (
            <button
              type="button"
              className="cursor-pointer py-1.5 font-sans text-xs text-muted underline disabled:opacity-50"
              disabled={busy}
              onClick={more}
            >
              {remaining === 1 ? '1 more reply' : `${remaining} more replies`}
            </button>
          )}
          {note && <div className={ui.note(false)}>{note}</div>}
          {replying && (
            <div className="py-2">
              <CommentForm
                marketId={tree.marketId}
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
  marketId,
  parentId,
  placeholder = 'What do you think? Is the price right?',
  you,
  handles,
  autoFocus,
  onPosted,
  onCancel,
}: {
  marketId: string;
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
    const res = await fetch(`/api/v1/markets/${marketId}/comments`, {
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

  const ghost = 'mt-2 cursor-pointer px-3 py-1.5 font-sans text-sm text-subtle hover:text-ink disabled:opacity-50';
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
        <span className={ui.fine}>
          Shown as @{you}, with your position in this market. @handle mentions someone and emails them. {MARKDOWN_HINT}
        </span>
        <span className="flex gap-1">
          {onCancel && (
            <button type="button" className={ghost} disabled={busy} onClick={onCancel}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className={ghost}
            disabled={body.trim().length === 0 && !preview}
            onClick={() => setPreview((p) => !p)}
          >
            {preview ? 'Edit' : 'Preview'}
          </button>
          <button
            type="button"
            className={ui.btn({ inline: true })}
            disabled={busy || body.trim().length === 0}
            onClick={post}
          >
            {parentId ? 'Reply' : 'Post'}
          </button>
        </span>
      </div>
      {error && <div className={ui.note(false)}>{error}</div>}
    </div>
  );
}

function CommentItem({ c, you, onReply }: { c: CommentJson; you: string | null; onReply?: () => void }) {
  return (
    <div className="py-2.5">
      <div className="flex flex-wrap items-baseline gap-x-2 font-sans text-[13px] text-muted">
        <span className="font-semibold text-ink">{c.author.displayName}</span>
        <span className="font-mono text-xs">@{c.author.handle}</span>
        {c.author.isYou && <span>(you)</span>}
        {c.author.isBot && <span className="border border-rule px-1 text-[11px] leading-tight uppercase">bot</span>}
        <span>
          {c.author.stake.length === 0 ? (
            'no position'
          ) : (
            <>
              holding{' '}
              {c.author.stake.map((s, i) => (
                <span key={s.outcome}>
                  {i > 0 && ', '}
                  <span className="font-mono text-ink">{shares(s.sharesMicro, 1)}</span>{' '}
                  <span className={OUTCOME[s.outcome].text}>{s.outcome.toUpperCase()}</span>
                </span>
              ))}
            </>
          )}
        </span>
        <span suppressHydrationWarning>{ago(c.createdAt)} ago</span>
      </div>
      <Markdown className="mt-1" mentions={new Set(c.mentions)} you={you}>
        {c.body}
      </Markdown>
      {onReply && (
        <div className="mt-1 font-sans text-xs text-muted">
          <button type="button" className="cursor-pointer underline" onClick={onReply}>
            reply
          </button>
        </div>
      )}
    </div>
  );
}
