'use client';

import { createContext, useContext, useId, useState } from 'react';
import { cn } from './cn';

const Ctx = createContext<{ active: string | null; set: (k: string | null) => void; scope: string } | null>(null);

/**
 * Footnotes whose references and notes point at each other (#78): hovering or focusing a reference (`FootnoteRef`)
 * highlights its note in the `FootnoteList`, and the other way round. Wrap a table and its notes in one.
 */
export function Footnotes({ children }: { children: React.ReactNode }) {
  const [active, set] = useState<string | null>(null);
  const scope = useId();
  return <Ctx.Provider value={{ active, set, scope }}>{children}</Ctx.Provider>;
}

function useNotes() {
  const c = useContext(Ctx);
  if (!c) throw new Error('FootnoteRef and FootnoteList go inside <Footnotes>');
  return c;
}

/** A reference to note `k` ("a", "b"…): a superscript link to it, which highlights it. */
export function FootnoteRef({ k }: { k: string }) {
  const { active, set, scope } = useNotes();
  return (
    <sup className="ml-px">
      <a
        href={`#${scope}-${k}`}
        aria-describedby={`${scope}-${k}`}
        onPointerEnter={() => set(k)}
        onPointerLeave={() => set(null)}
        onFocus={() => set(k)}
        onBlur={() => set(null)}
        className={cn('rounded-sm px-px font-normal no-underline', active === k ? 'bg-ink text-card' : 'text-muted')}
      >
        {k}
      </a>
    </sup>
  );
}

/** The notes, in a line under their table; the one referred to by the hovered reference is highlighted. */
export function FootnoteList({
  notes,
  className,
}: {
  notes: { k: string; text: React.ReactNode }[];
  className?: string;
}) {
  const { active, set, scope } = useNotes();
  if (notes.length === 0) return null;
  return (
    <p className={cn('mt-2 font-sans text-xs leading-relaxed text-muted', className)}>
      {notes.map((n) => (
        <span
          key={n.k}
          id={`${scope}-${n.k}`}
          onPointerEnter={() => set(n.k)}
          onPointerLeave={() => set(null)}
          className={cn('mr-3 inline-block rounded-sm transition-colors', active === n.k && 'bg-highlight text-ink')}
        >
          <sup className="mr-0.5">{n.k}</sup>
          {n.text}
        </span>
      ))}
    </p>
  );
}
