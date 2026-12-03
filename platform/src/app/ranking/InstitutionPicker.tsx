'use client';

import { Button, NativeSelect } from '@/components/ui';
import { rankingPath } from '@/lib/nav';

/**
 * Which board the ranking shows (#239): everyone's, or one institution's. A plain GET form, so it works without
 * JavaScript (with its button); with it, a choice loads the board at once. The viewer's own institution comes first
 * when it has a board, then every other, the most traders first. An institution not in the list (an old link) stays
 * chosen, so the select never claims a board the page isn't showing.
 */
export function InstitutionPicker({
  current,
  yours,
  institutions,
  sort,
  order,
}: {
  current: string | null;
  yours: string | null;
  institutions: { name: string; traders: number }[];
  /** The page's sort and order, kept when the board changes; `null` for the defaults. */
  sort: string | null;
  order: string | null;
}) {
  const mine = institutions.find((i) => i.name === yours);
  const others = institutions.filter((i) => i.name !== yours);
  const unknown = current !== null && !institutions.some((i) => i.name === current);
  if (institutions.length === 0 && current === null) return null;
  return (
    <form action={rankingPath} method="get" className="flex items-center gap-2 font-sans text-[13px]">
      <label htmlFor="ranking-board" className="text-muted">
        Board
      </label>
      {sort && <input type="hidden" name="sort" value={sort} />}
      {order && <input type="hidden" name="order" value={order} />}
      {/* `defaultValue` is read once, so the key makes the select start again when the address changes its board:
          a click on an institution in a row (#332), or the back button. */}
      <NativeSelect
        key={current ?? ''}
        id="ranking-board"
        name="institution"
        defaultValue={current ?? ''}
        submitOnChange
      >
        <option value="">Everyone</option>
        {mine && <option value={mine.name}>{`${mine.name} (yours, ${mine.traders})`}</option>}
        {unknown && <option value={current}>{current}</option>}
        {others.map((i) => (
          <option key={i.name} value={i.name}>
            {`${i.name} (${i.traders})`}
          </option>
        ))}
      </NativeSelect>
      <noscript>
        <Button type="submit" variant="link" className="text-[13px]">
          Show
        </Button>
      </noscript>
    </form>
  );
}
