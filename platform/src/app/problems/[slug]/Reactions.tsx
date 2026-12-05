'use client';

import { usePathname, useRouter } from 'next/navigation';
import { track } from '@/lib/track';
import { useState } from 'react';
import { authHref } from '@/lib/return-to';
import { cn, Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/ui';
import { QUICK_REACTIONS, REACTIONS, type Reaction } from '@/lib/reactions';

/** The wire form of `S.Reactions`: one entry per emoji anyone gave, in the order of `REACTIONS`. */
export type ReactionsJson = { emoji: Reaction; count: number; mine: boolean; handles: string[] }[];

/**
 * A comment's emoji reactions, as on WhatsApp: a pill per emoji with its
 * count, yours outlined, and a button that opens six to pick from, and "+"
 * for the rest. One
 * reaction per person: picking another replaces yours, picking yours again
 * takes it back, and so does clicking your pill. Who reacted shows on hover.
 *
 * What the server answered is shown until the next poll brings the comment
 * again, so a reaction shows at once and the polled list stays the truth.
 */
export function Reactions({
  commentId,
  reactions,
  canReact,
}: {
  commentId: string;
  reactions: ReactionsJson;
  /** Signed in: may react. Signed out, reacting takes them to sign in (or up), and back here. */
  canReact: boolean;
}) {
  // The server's answer to our last change, valid while the polled list is the one it replaced.
  const [local, setLocal] = useState<{ base: string; reactions: ReactionsJson } | null>(null);
  const [busy, setBusy] = useState(false);
  const polled = JSON.stringify(reactions);
  const shown = local && local.base === polled ? local.reactions : reactions;
  const mine = shown.find((r) => r.mine)?.emoji ?? null;

  const router = useRouter();
  const here = usePathname();
  const signIn = () => router.push(authHref('/sign-in', here));

  async function pick(emoji: Reaction) {
    if (!canReact) return signIn();
    if (busy) return;
    setBusy(true);
    const off = emoji === mine;
    const res = await fetch(`/api/v1/comments/${commentId}/reaction`, {
      method: off ? 'DELETE' : 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: off ? undefined : JSON.stringify({ emoji }),
    }).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      track('reaction_toggled', { target: emoji, on: !off });
      setLocal({ base: polled, reactions: (await res.json()) as ReactionsJson });
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {shown.map((r) => (
        <button
          key={r.emoji}
          type="button"
          disabled={busy}
          onClick={() => void pick(r.emoji)}
          title={who(r)}
          aria-label={`${r.emoji} ${r.count}${r.mine ? ', yours' : ''}: ${who(r)}`}
          aria-pressed={r.mine}
          className={cn(
            'group inline-flex cursor-pointer items-center gap-1 rounded-full border px-1.5 py-px font-sans text-xs leading-5 transition-colors max-sm:py-1.5',
            'hover:border-ink hover:bg-highlight hover:text-ink disabled:cursor-wait',
            r.mine ? 'border-accent bg-accent/10 text-ink' : 'border-rule bg-card text-muted',
          )}
        >
          <span className="text-[13px] transition-transform group-hover:scale-125">{r.emoji}</span>
          {r.count}
        </button>
      ))}
      {canReact ? (
        <Picker mine={mine} onPick={(e) => void pick(e)} />
      ) : (
        <button
          type="button"
          aria-label="React (sign in)"
          title="Sign in to react"
          onClick={signIn}
          className={REACT_BUTTON}
        >
          ☺︎+
        </button>
      )}
    </span>
  );
}

/** The ☺︎+ that opens the picker, or signed out, the sign-in. */
const REACT_BUTTON =
  'inline-flex h-[22px] cursor-pointer items-center rounded-full border border-transparent px-1.5 text-[13px] text-faint max-sm:h-9 max-sm:px-2.5 grayscale transition-colors hover:border-ink hover:bg-highlight hover:text-ink hover:grayscale-0 data-[state=open]:border-rule data-[state=open]:grayscale-0';

/**
 * The picker: the quick six in a bubble, and "+" opening every emoji in a
 * grid, as WhatsApp does. Picking closes it.
 */
function Picker({ mine, onPick }: { mine: Reaction | null; onPick: (emoji: Reaction) => void }) {
  const [all, setAll] = useState(false);
  const choice = (emoji: Reaction, size: string) => (
    <PopoverClose key={emoji} asChild>
      <button
        type="button"
        onClick={() => onPick(emoji)}
        aria-label={emoji === mine ? `${emoji}, yours: take it back` : emoji}
        aria-pressed={emoji === mine}
        className={cn(
          'cursor-pointer rounded-full transition-transform hover:scale-125 hover:bg-highlight',
          size,
          emoji === mine && 'bg-highlight',
        )}
      >
        {emoji}
      </button>
    </PopoverClose>
  );
  return (
    <Popover onOpenChange={(open) => !open && setAll(false)}>
      <PopoverTrigger aria-label="React" title="React" className={REACT_BUTTON}>
        ☺︎+
      </PopoverTrigger>
      {all ? (
        <PopoverContent side="top" align="start" className="w-[min(340px,calc(100vw-32px))] p-2">
          <div className="grid grid-cols-8 gap-0.5" role="group" aria-label="All reactions">
            {REACTIONS.map((emoji) => choice(emoji, 'size-9 text-xl'))}
          </div>
        </PopoverContent>
      ) : (
        <PopoverContent side="top" align="start" className="flex w-auto items-center gap-0.5 rounded-full p-1">
          {QUICK_REACTIONS.map((emoji) => choice(emoji, 'size-9 text-xl'))}
          <button
            type="button"
            onClick={() => setAll(true)}
            aria-label="More reactions"
            title="More"
            className="size-9 cursor-pointer rounded-full bg-highlight font-sans text-lg text-muted hover:text-ink"
          >
            +
          </button>
        </PopoverContent>
      )}
    </Popover>
  );
}

/** "@ada, @kurt and 3 more". */
function who(r: ReactionsJson[number]): string {
  const names = r.handles.map((h) => `@${h}`);
  const more = r.count - names.length;
  if (more > 0) return `${names.join(', ')} and ${more} more`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
}
