/**
 * The emoji a comment can be reacted to with, as on WhatsApp: one reaction
 * per account per comment, from a curated set: the six offered first
 * ({@link QUICK_REACTIONS}), and more behind "+". A set rather than any emoji
 * keeps arbitrary text out of a field shown to everyone, and is checked on
 * the server. Its order is the order reactions are shown in. Shared by the
 * server and the browser.
 */
// Grouped by kind: the quick six, faces, hands, things.
export const REACTIONS = [
  // offered first
  '👍',
  '❤️',
  '😂',
  '😮',
  '😢',
  '🙏',
  // faces
  '😀',
  '😄',
  '😅',
  '🤣',
  '😊',
  '😍',
  '🥳',
  '😎',
  '🤓',
  '🧐',
  '🤔',
  '🤨',
  '😐',
  '🙄',
  '😬',
  '😴',
  '🤯',
  '😱',
  '😭',
  '😡',
  '🤡',
  '💀',
  // hands
  '👎',
  '👏',
  '🙌',
  '👀',
  '💪',
  '🤝',
  '✌️',
  '🤞',
  '👌',
  // things
  '🔥',
  '💯',
  '✅',
  '❌',
  '⚠️',
  '❓',
  '💡',
  '🎉',
  '🚀',
  '🏆',
  '🎯',
  '📈',
  '📉',
  '💸',
  '🧠',
  '🤖',
  '♾️',
  '🧮',
] as const;
export type Reaction = (typeof REACTIONS)[number];

/** The ones the picker offers first. */
export const QUICK_REACTIONS = REACTIONS.slice(0, 6);

/** How many reactors' handles a comment carries per emoji, for "who reacted". */
export const REACTORS_SHOWN = 10;
