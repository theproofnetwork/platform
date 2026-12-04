/**
 * Which comments a person has folded or shown by hand (#365), by comment id. Nothing here knows the page.
 *
 * Every comment keeps its own flag, and a fold never changes another one: folding a comment hides the replies
 * under it (the page nests each comment's `<details>` in its parent's, so a closed one hides everything inside),
 * but their flags stay as they were. So folding a reply and then folding and showing its parent leaves the reply
 * folded, and a reply that was open is still open. The browser does the hiding; this only keeps the flags.
 */
export type Folds = ReadonlyMap<string, boolean>;

/** Whether a comment is open: the person's last choice, else how it starts (`startsOpen`: a very low score starts folded). */
export function isOpen(folds: Folds, id: string, startsOpen: boolean): boolean {
  return folds.get(id) ?? startsOpen;
}

/** The flags after a person folds (`open` false) or shows (true) one comment: every other comment's flag is as it was. */
export function withOpen(folds: Folds, id: string, open: boolean): Folds {
  return new Map(folds).set(id, open);
}
