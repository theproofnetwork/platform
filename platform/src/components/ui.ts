/**
 * Class lists for the patterns the UI repeats, ported from acceptodds. Each one
 * is a complete look: callers may add utilities for properties it leaves alone,
 * never override one it sets, because Tailwind resolves a conflict by
 * stylesheet order, not by class order. A variant is a parameter instead.
 */

/** Headings are set like a paper's: serif small caps, not bold. */
const sectionLook = 'font-serif text-lg leading-snug font-normal [font-variant-caps:small-caps] text-ink';
const subsectionLook = 'font-serif text-[15px] leading-snug font-normal [font-variant-caps:small-caps] text-ink';

export const ui = {
  section: sectionLook,
  boxHeading: `mb-2 ${subsectionLook}`,
  empty: 'py-7.5 italic text-muted',
  /** A figure's caption, under it: "<b>Figure N.</b> …". */
  caption: 'mt-1 text-[13px] text-subtle',
  /** A table's `<caption>`, above it as in a paper: "<b>Table N.</b> …". */
  tableCaption: 'mb-1 text-left font-serif text-[13px] text-subtle',
  fine: 'mt-1.5 text-xs text-faint',
  box: 'border border-frame bg-card p-3.5 font-sans text-sm',
  /** A label on the left, a value on the right. */
  kv: 'flex justify-between gap-3 tabular-nums [&>span:first-child]:text-muted',
  /** Booktabs: a heavy rule above, a light one under the header, a heavy one below, nothing vertical. */
  th: (numeric = false) =>
    `border-b border-ink py-1.5 pr-2 font-serif text-sm font-semibold text-ink ${numeric ? 'text-right' : 'text-left'}`,
  td: 'py-[5px] pr-2',
  table: 'mt-3 w-full border-collapse border-y-[1.5px] border-ink [&>tbody>tr:hover]:bg-highlight/50',
  pnl: (micro: string | bigint) => {
    const v = typeof micro === 'bigint' ? micro : BigInt(micro);
    return v > 0n ? 'text-up' : v < 0n ? 'text-down' : 'text-ink';
  },
  note: (ok: boolean) => `mt-2 text-[13px] ${ok ? 'text-up' : 'text-down'}`,
  input:
    'mb-2 w-full border border-rule-strong bg-white p-[7px] font-sans text-[15px] leading-[normal] text-ink narrow:text-base',
  linkBtn: 'cursor-pointer text-accent hover:underline disabled:cursor-default disabled:opacity-50',
  /** `inline`: sized to its label. `fill`: a background class in place of ink. `ghost`: the quieter second choice. */
  btn: ({ inline = false, fill = '', ghost = false } = {}) =>
    `mt-2 block cursor-pointer text-center font-sans text-sm leading-[normal] font-semibold hover:no-underline disabled:cursor-default disabled:opacity-50 ${
      ghost ? 'bg-rule-soft text-ink' : `${fill || 'bg-ink'} text-white`
    } ${inline ? 'px-4 py-1.5' : 'w-full p-2'}`,
};

/** The two outcomes' colours: YES green, NO red, as text, a pressed segment, and a buy button. */
export const OUTCOME = {
  yes: { text: 'text-up', fill: 'border-up bg-up text-white', strong: 'bg-up', hex: '#1a7f37' },
  no: { text: 'text-down', fill: 'border-down bg-down text-white', strong: 'bg-down', hex: '#b31b1b' },
} as const;
