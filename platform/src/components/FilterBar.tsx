'use client';

import { ArrowDownUp, ChevronLeft, Check, ListFilter, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { hrefWith, inOrder, joinWords, sameValues, searchNames, type Param } from '@/lib/filters';
import { Button, Input, Popover, PopoverContent, PopoverTrigger, cn } from './ui';

/** A value a choice filter offers. `group` puts it under a heading of its own in the list. */
export interface ChoiceOption {
  value: string;
  label: string;
  /** Small text after the label: a count. */
  hint?: string;
  group?: string;
}

/** How a filter with several values combines them: every value ("and") or any one of them ("or"). */
export interface Combine {
  value: 'and' | 'or';
  /**
   * The address's parameter that lets the viewer switch (`match`, which says `any` for "or"). Left out, the way is
   * fixed: the chip says it and the list doesn't offer the other.
   */
  key?: string;
}

interface FieldBase {
  /** The address's parameter. */
  key: string;
  /** What the filter is called: "Institution". */
  label: string;
}

/**
 * One filter: values picked from a list that can be searched (any number of them, each in the address as `?key=a&key=b`),
 * or a few words typed.
 */
export type FilterField = FieldBase &
  (
    | {
        kind: 'choice';
        options: ChoiceOption[];
        /** The values now: none when the filter isn't set. */
        values: string[];
        /** What the page shows when none is set ("open"): left out of the address, and no chip while it is all there is. */
        defaultValues?: string[];
        /** How the values combine; "or" when left out. */
        combine?: Combine;
        /** Values that can't go with another ("all"): choosing one drops the rest, choosing another drops it. */
        exclusive?: string[];
        /**
         * The options, and the counts after them, follow the other filters (the page counts them under what is chosen).
         * After a click they are the old ones until the page has answered, so the list fades then, and is not mistaken
         * for the answer.
         */
        refines?: boolean;
      }
    | { kind: 'text'; value: string | null; placeholder?: string }
  );

type ChoiceField = Extract<FilterField, { kind: 'choice' }>;

/** How the list is ordered: one of `options`, and which way when it can be turned round. */
export interface OrderBy {
  sortKey: string;
  value: string;
  /** The order the page starts with: it is left out of the address. */
  defaultValue: string;
  options: { value: string; label: string; title?: string }[];
  /**
   * Which way, for a list that can be turned round (the ranking can). Left out, an order has its direction built in
   * ("Most likely" and "Least likely" are two orders), and choosing the order that is on does nothing.
   */
  direction?: {
    key: string;
    value: 'asc' | 'desc';
    /** The direction the page starts with: it is left out of the address, and a new order starts with it. */
    default: 'asc' | 'desc';
    /** What each direction is called: "Most first". */
    labels: { desc: string; asc: string };
  };
}

/** Moves the focus along the choices of a list with the arrow keys; the search box is the way in and back out. */
function moveFocus(e: KeyboardEvent<HTMLElement>, list: HTMLElement | null, search: HTMLElement | null) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === 'ArrowDown' ? at + 1 : at - 1;
  e.preventDefault();
  if (next < 0) search?.focus();
  else items[Math.min(next, items.length - 1)]?.focus();
}

const chip = 'inline-flex items-center border border-rule bg-white text-[13px] leading-none';

/** The address's say on how a filter's values combine: `any` for "or", and nothing for "and" or for fewer than two values. */
function matchParam(f: ChoiceField, values: readonly string[], way: 'and' | 'or'): Record<string, Param> {
  return f.combine?.key ? { [f.combine.key]: values.length > 1 && way === 'or' ? 'any' : null } : {};
}

/**
 * Filters and an order for a list, in the style of Notion's (#336): a "Filter by" button that opens a list of fields to
 * search, then the field's values to search; chips after it for the filters that are set (the button keeps its place
 * at the left as they come and go); and an "Order by" button at the right. A filter
 * can take several values: each is ticked or not in its list, which stays open, and the list is filtered at once. The
 * chip says how they combine ("and" or "or").
 *
 * The address is the one source of truth. The page reads it and gives the bar `fields` and `order` as they are; a
 * choice only goes to the address that has it (`hrefWith`), so the chips are right after a click on a link in the
 * list, after the back button, and in a link someone sent. The bar shows a click before the page has answered it, and
 * takes the page's word again when it has. A chip's cross is a plain link, and a form in `noscript` stands in for the
 * buttons, so the list can be filtered without JavaScript.
 */
export function FilterBar({
  path,
  fields,
  order,
  keep = {},
  suggested,
  label,
  className,
}: {
  /** The page's own path: `/ranking`. */
  path: string;
  fields: FilterField[];
  order: OrderBy;
  /** Other parameters of the address that a choice keeps (a search). */
  keep?: Record<string, string>;
  /**
   * A few values of a choice filter, one click each, beside "Filter by": the most used tags. A click ticks the value or,
   * when it is already ticked, unticks it, as in the filter's own list.
   */
  suggested?: { key: string; values: string[] };
  /** What the bar is called, for a screen reader: "Filter and order the markets". */
  label?: string;
  className?: string;
}) {
  const router = useRouter();

  // What a click has chosen that the page hasn't answered yet. It is dropped when the page's own values change,
  // which is when the answer comes.
  const signature = JSON.stringify(
    fields.map((f) => (f.kind === 'choice' ? [f.key, f.values, f.combine?.value] : [f.key, f.value])),
  );
  const [seen, setSeen] = useState(signature);
  const [local, setLocal] = useState<{ values: Record<string, string[]>; match: Record<string, 'and' | 'or'> }>({
    values: {},
    match: {},
  });
  if (seen !== signature) {
    setSeen(signature);
    setLocal({ values: {}, match: {} });
  }
  const valuesOf = (f: ChoiceField) => local.values[f.key] ?? f.values;
  const wayOf = (f: ChoiceField) => local.match[f.key] ?? f.combine?.value ?? 'or';
  /** What the filter shows: its values, or the page's own when none is set. */
  const shownOf = (f: ChoiceField) => (valuesOf(f).length > 0 ? valuesOf(f) : (f.defaultValues ?? []));
  /** Whether the filter is set: it has values, and not only what the page shows anyway. */
  const isSet = (f: FilterField) =>
    f.kind === 'text'
      ? f.value !== null
      : valuesOf(f).length > 0 && !(f.defaultValues && sameValues(valuesOf(f), f.defaultValues));
  /** Whether a click is still waiting for the page's answer: what the bar shows is not yet what the page has. */
  const waiting = fields.some(
    (f) =>
      f.kind === 'choice' &&
      ((local.values[f.key] !== undefined && !sameValues(local.values[f.key], f.values)) ||
        // The way is the address's only with two values or more.
        (local.match[f.key] !== undefined && valuesOf(f).length > 1 && local.match[f.key] !== f.combine?.value)),
  );
  const labelOf = (f: ChoiceField, value: string) => f.options.find((o) => o.value === value)?.label ?? value;
  const summary = (f: FilterField) =>
    f.kind === 'text'
      ? (f.value ?? '')
      : joinWords(
          valuesOf(f).map((v) => labelOf(f, v)),
          wayOf(f),
        );

  const params: Record<string, Param> = { ...keep };
  const defaults: Record<string, string | readonly string[]> = {};
  for (const f of fields) {
    if (f.kind === 'text') {
      params[f.key] = f.value;
      continue;
    }
    params[f.key] = valuesOf(f);
    if (f.defaultValues) defaults[f.key] = f.defaultValues;
    Object.assign(params, matchParam(f, valuesOf(f), wayOf(f)));
  }
  params[order.sortKey] = order.value;
  defaults[order.sortKey] = order.defaultValue;
  if (order.direction) {
    params[order.direction.key] = order.direction.value;
    defaults[order.direction.key] = order.direction.default;
  }
  const to = (patch: Record<string, Param>) => hrefWith(path, params, patch, defaults);
  const go = (patch: Record<string, Param>) => {
    const next = to(patch);
    if (next !== to({})) router.push(next, { scroll: false });
  };

  const [adding, setAdding] = useState(false);
  /** The field being chosen a value for; `null` while the list of fields shows. */
  const [picking, setPicking] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [ordering, setOrdering] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  const field = fields.find((f) => f.key === picking) ?? null;
  const suggestedField = fields.find((f): f is ChoiceField => f.kind === 'choice' && f.key === suggested?.key);
  const set = fields.filter(isSet);

  function open(next: boolean, key: string | null = null) {
    setAdding(next);
    setPicking(next ? key : null);
    // A text filter opens on what it says; a list opens unfiltered, with the chosen values marked.
    const f = fields.find((f) => f.key === key);
    setQuery(next && f?.kind === 'text' ? (f.value ?? '') : '');
  }
  /** Sets a text filter and closes the list. */
  function apply(f: FilterField, value: string | null) {
    open(false);
    go({ [f.key]: value });
  }
  /** Ticks a value of a list, or unticks it; the list stays open for the next. */
  function toggle(f: ChoiceField, value: string) {
    const now = shownOf(f);
    let next: string[];
    if (now.includes(value)) next = now.filter((v) => v !== value);
    else if (f.exclusive?.includes(value)) next = [value];
    else next = [...now.filter((v) => !f.exclusive?.includes(v)), value];
    next = inOrder(
      next,
      f.options.map((o) => o.value),
    );
    setLocal((l) => ({ ...l, values: { ...l.values, [f.key]: next } }));
    go({ [f.key]: next, ...matchParam(f, next, wayOf(f)) });
  }
  function switchWay(f: ChoiceField, way: 'and' | 'or') {
    setLocal((l) => ({ ...l, match: { ...l.match, [f.key]: way } }));
    go(matchParam(f, valuesOf(f), way));
  }
  /** The address without this filter's values (and the way they combine). */
  const without = (f: FilterField): Record<string, Param> => ({
    [f.key]: null,
    ...(f.kind === 'choice' && f.combine?.key ? { [f.combine.key]: null } : {}),
  });

  const fieldMatches = searchNames(fields, picking === null ? query : '', (f) => f.label);
  const options =
    field?.kind === 'choice' ? searchNames(field.options, query, (o) => `${o.label} ${o.group ?? ''}`) : [];
  const groups = [...new Set(options.map((o) => o.group ?? ''))];
  const sorted = order.options.find((o) => o.value === order.value) ?? order.options[0];

  return (
    <div
      role="group"
      aria-label={label}
      className={cn('flex flex-wrap items-center gap-2 font-sans text-[13px]', className)}
    >
      <Popover open={adding} onOpenChange={(next) => open(next, picking)}>
        <PopoverTrigger asChild>
          <Button type="button" variant="subtle" size="sm" className="inline-flex items-center gap-1.5 text-[13px]">
            <ListFilter aria-hidden="true" className="size-3.5" />
            Filter by
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-[min(320px,calc(100vw-32px))] p-0">
          {field === null ? (
            <>
              <div className="border-b border-rule p-2">
                <Input
                  ref={search}
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && fieldMatches[0]) open(true, fieldMatches[0].key);
                    if (e.key === 'ArrowDown') moveFocus(e, list.current, search.current);
                  }}
                  placeholder="Filter by…"
                  aria-label="Search the filters"
                  aria-controls={listId}
                  className="text-[13px]"
                />
              </div>
              <div
                id={listId}
                ref={list}
                role="listbox"
                aria-label="Filters"
                onKeyDown={(e) => moveFocus(e, list.current, search.current)}
                className="max-h-64 overflow-y-auto py-1"
              >
                {fieldMatches.map((f) => (
                  <button
                    key={f.key}
                    type="button"
                    role="option"
                    aria-selected={isSet(f)}
                    onClick={() => open(true, f.key)}
                    className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-highlight focus:bg-highlight focus:outline-none"
                  >
                    {f.label}
                    {isSet(f) && <span className="truncate text-muted">{summary(f)}</span>}
                  </button>
                ))}
                {fieldMatches.length === 0 && <p className="px-3 py-2 text-muted">No filter by that name.</p>}
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-1 border-b border-rule p-2">
                <button
                  type="button"
                  aria-label="Back to the filters"
                  title="Back"
                  className="cursor-pointer p-1 text-muted hover:text-ink"
                  onClick={() => open(true)}
                >
                  <ChevronLeft aria-hidden="true" className="size-4" />
                </button>
                <span className="text-muted">{field.label}</span>
              </div>
              {field.kind === 'text' ? (
                <form
                  className="flex gap-2 p-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    apply(field, query.trim() || null);
                  }}
                >
                  <Input
                    ref={search}
                    autoFocus
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={field.placeholder ?? field.label}
                    aria-label={field.label}
                    className="text-[13px]"
                  />
                  <Button type="submit" variant="primary" size="sm">
                    Apply
                  </Button>
                </form>
              ) : (
                <>
                  <div className="border-b border-rule p-2">
                    <Input
                      ref={search}
                      autoFocus
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && options[0]) toggle(field, options[0].value);
                        if (e.key === 'ArrowDown') moveFocus(e, list.current, search.current);
                      }}
                      placeholder={`Search ${field.label.toLowerCase()}…`}
                      aria-label={`Search ${field.label.toLowerCase()}`}
                      aria-controls={listId}
                      className="text-[13px]"
                    />
                  </div>
                  <div
                    id={listId}
                    ref={list}
                    role="listbox"
                    aria-label={field.label}
                    aria-multiselectable="true"
                    aria-busy={field.refines && waiting ? true : undefined}
                    onKeyDown={(e) => moveFocus(e, list.current, search.current)}
                    // Faded only if the answer is slow (the delay), and at once back to full when it comes.
                    className={cn(
                      'max-h-64 overflow-y-auto py-1',
                      field.refines && waiting && 'opacity-50 transition-opacity delay-200 duration-200',
                    )}
                  >
                    {groups.map((g) => (
                      <div key={g}>
                        {g && <div className="px-3 pt-2 pb-1 text-[11px] tracking-wide text-faint uppercase">{g}</div>}
                        {options
                          .filter((o) => (o.group ?? '') === g)
                          .map((o) => {
                            const on = shownOf(field).includes(o.value);
                            return (
                              <button
                                key={o.value}
                                type="button"
                                role="option"
                                aria-selected={on}
                                onClick={() => toggle(field, o.value)}
                                className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-highlight focus:bg-highlight focus:outline-none"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <Check aria-hidden="true" className={cn('size-3.5 shrink-0', !on && 'invisible')} />
                                  <span className="truncate">{o.label}</span>
                                </span>
                                {o.hint && <span className="shrink-0 text-muted">{o.hint}</span>}
                              </button>
                            );
                          })}
                      </div>
                    ))}
                    {options.length === 0 && <p className="px-3 py-2 text-muted">Nothing by that name.</p>}
                  </div>
                  {field.combine?.key && (
                    <div className="flex items-center gap-2 border-t border-rule px-3 py-2 text-[12px] text-muted">
                      <span>Match</span>
                      {(['and', 'or'] as const).map((way) => (
                        <button
                          key={way}
                          type="button"
                          aria-pressed={wayOf(field) === way}
                          onClick={() => switchWay(field, way)}
                          className={cn(
                            'cursor-pointer border px-2 py-1 leading-none',
                            wayOf(field) === way
                              ? 'border-ink bg-white text-ink'
                              : 'border-rule hover:border-rule-strong hover:text-ink',
                          )}
                        >
                          {way === 'and' ? 'All of them' : 'Any of them'}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </PopoverContent>
      </Popover>

      {suggestedField && suggested && suggested.values.length > 0 && (
        <span
          className="inline-flex flex-wrap items-center gap-1.5 text-xs"
          aria-label="Suggested filters"
          role="group"
        >
          {suggested.values.map((v) => {
            const on = shownOf(suggestedField).includes(v);
            const next = on ? shownOf(suggestedField).filter((x) => x !== v) : [...shownOf(suggestedField), v];
            return (
              // A link, so it works without JavaScript; with it, the bar shows the click at once.
              <Link
                key={v}
                href={to({ [suggestedField.key]: next, ...matchParam(suggestedField, next, wayOf(suggestedField)) })}
                aria-pressed={on}
                title={`${on ? 'Remove' : 'Filter by'} the ${suggestedField.label.toLowerCase()} “${labelOf(suggestedField, v)}”`}
                onClick={(e) => {
                  e.preventDefault();
                  toggle(suggestedField, v);
                }}
                className={cn(
                  'border px-1.5 py-px leading-snug whitespace-nowrap max-sm:py-2',
                  on ? 'border-ink text-ink' : 'border-rule text-muted hover:border-ink hover:text-ink',
                )}
              >
                {labelOf(suggestedField, v)}
              </Link>
            );
          })}
        </span>
      )}

      {set.map((f) => (
        <span key={f.key} className={chip}>
          <button
            type="button"
            className="cursor-pointer px-2 py-1.5 text-muted hover:text-ink max-sm:py-3"
            title={`Change ${f.label.toLowerCase()}`}
            onClick={() => open(true, f.key)}
          >
            {f.label}: <span className="text-ink">{summary(f)}</span>
          </button>
          <Link
            href={to(without(f))}
            aria-label={`Remove the ${f.label.toLowerCase()} filter`}
            title="Remove"
            className="flex items-center border-l border-rule px-1.5 py-1.5 text-muted hover:text-ink max-sm:px-3 max-sm:py-3"
          >
            <X aria-hidden="true" className="size-3" />
          </Link>
        </span>
      ))}

      <Popover open={ordering} onOpenChange={setOrdering}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="subtle"
            size="sm"
            className="ml-auto inline-flex items-center gap-1.5 text-[13px]"
          >
            <ArrowDownUp aria-hidden="true" className="size-3.5" />
            Order by: <span className="text-muted">{sorted.label}</span>
            {order.direction && (
              <span aria-hidden="true" className="text-[10px] text-muted">
                {order.direction.value === 'desc' ? '▼' : '▲'}
              </span>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-[min(280px,calc(100vw-32px))] p-0">
          <div role="listbox" aria-label="Order by" className="py-1">
            {order.options.map((o) => {
              const on = o.value === order.value;
              return (
                <button
                  key={o.value}
                  type="button"
                  role="option"
                  aria-selected={on}
                  title={o.title}
                  onClick={() => {
                    setOrdering(false);
                    const dir = order.direction;
                    // The same again turns it round; another starts from the page's own direction.
                    if (on) {
                      if (dir) go({ [dir.key]: dir.value === 'desc' ? 'asc' : 'desc' });
                    } else go({ [order.sortKey]: o.value, ...(dir && { [dir.key]: dir.default }) });
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-highlight focus:bg-highlight focus:outline-none"
                >
                  <span className="flex items-center gap-1.5">
                    <Check aria-hidden="true" className={cn('size-3.5', !on && 'invisible')} />
                    {o.label}
                  </span>
                  {on && order.direction && (
                    <span className="text-muted">{order.direction.labels[order.direction.value]}</span>
                  )}
                </button>
              );
            })}
          </div>
          {order.direction && (
            <p className="border-t border-rule px-3 py-2 text-[12px] text-muted">
              Choose the order again to turn it round.
            </p>
          )}
        </PopoverContent>
      </Popover>

      <noscript>
        <form action={path} method="get" className="flex flex-wrap items-center gap-2">
          {Object.entries(keep).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          {order.value !== order.defaultValue && <input type="hidden" name={order.sortKey} value={order.value} />}
          {order.direction && order.direction.value !== order.direction.default && (
            <input type="hidden" name={order.direction.key} value={order.direction.value} />
          )}
          {fields.map((f) =>
            f.kind === 'choice' ? (
              <label key={f.key} className="inline-flex items-start gap-1.5 text-muted">
                {f.label}
                {/* A plain list: Ctrl or Shift picks more than one. */}
                <select
                  name={f.key}
                  multiple
                  size={Math.min(5, Math.max(2, f.options.length))}
                  defaultValue={f.values.length > 0 ? f.values : (f.defaultValues ?? [])}
                  className="border border-rule bg-white px-2 py-1 font-sans text-[13px] text-ink"
                >
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {f.combine?.key && (
                  <select
                    name={f.combine.key}
                    defaultValue={f.combine.value === 'or' ? 'any' : 'all'}
                    aria-label={`How the ${f.label.toLowerCase()} values combine`}
                    className="border border-rule bg-white px-2 py-1 font-sans text-[13px] text-ink"
                  >
                    <option value="all">All of them</option>
                    <option value="any">Any of them</option>
                  </select>
                )}
              </label>
            ) : (
              <label key={f.key} className="inline-flex items-center gap-1.5 text-muted">
                {f.label}
                <Input name={f.key} defaultValue={f.value ?? ''} className="w-40 text-[13px]" />
              </label>
            ),
          )}
          <Button type="submit" variant="link" className="text-[13px]">
            Show
          </Button>
        </form>
      </noscript>
    </div>
  );
}
