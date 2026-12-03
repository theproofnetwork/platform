'use client';

import { ArrowDownUp, ChevronLeft, Check, ListFilter, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { hrefWith, searchNames } from '@/lib/filters';
import { Button, Input, NativeSelect, Popover, PopoverContent, PopoverTrigger, cn } from './ui';

/** A value a choice filter offers. `group` puts it under a heading of its own in the list. */
export interface ChoiceOption {
  value: string;
  label: string;
  /** Small text after the label: a count. */
  hint?: string;
  group?: string;
}

interface FieldBase {
  /** The address's parameter. */
  key: string;
  /** What the filter is called: "Institution". */
  label: string;
  /** The value now, `null` when the filter isn't set. */
  value: string | null;
  /** What the chip says for the value, when it isn't the value itself (a name for an id). */
  valueLabel?: string;
  /** The value the page starts with when the filter is off ("open"): left out of the address. `value` is then `null`. */
  defaultValue?: string;
}

/** One filter: a value picked from a list that can be searched, or a few words typed. */
export type FilterField = FieldBase &
  ({ kind: 'choice'; options: ChoiceOption[] } | { kind: 'text'; placeholder?: string });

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

/**
 * Filters and an order for a list, in the style of Notion's (#336): chips for the filters that are set, a "Filter by"
 * button that opens a list of fields to search, then the field's values to search, and an "Order by" button.
 *
 * The address is the one source of truth. The page reads it and gives the bar `fields` and `order` as they are; a
 * choice only goes to the address that has it (`hrefWith`), so the chips are right after a click on a link in the
 * list, after the back button, and in a link someone sent. A chip's cross is a plain link, and a form in `noscript`
 * stands in for the buttons, so the list can be filtered without JavaScript.
 */
export function FilterBar({
  path,
  fields,
  order,
  keep = {},
  label,
  className,
}: {
  /** The page's own path: `/ranking`. */
  path: string;
  fields: FilterField[];
  order: OrderBy;
  /** Other parameters of the address that a choice keeps (a search). */
  keep?: Record<string, string>;
  /** What the bar is called, for a screen reader: "Filter and order the markets". */
  label?: string;
  className?: string;
}) {
  const router = useRouter();
  const params: Record<string, string | null> = {
    ...keep,
    ...Object.fromEntries(fields.map((f) => [f.key, f.value])),
    [order.sortKey]: order.value,
    ...(order.direction && { [order.direction.key]: order.direction.value }),
  };
  const defaults: Record<string, string> = {
    ...Object.fromEntries(fields.flatMap((f) => (f.defaultValue === undefined ? [] : [[f.key, f.defaultValue]]))),
    [order.sortKey]: order.defaultValue,
    ...(order.direction && { [order.direction.key]: order.direction.default }),
  };
  const to = (patch: Record<string, string | null>) => hrefWith(path, params, patch, defaults);
  const go = (patch: Record<string, string | null>) => router.push(to(patch), { scroll: false });

  const [adding, setAdding] = useState(false);
  /** The field being chosen a value for; `null` while the list of fields shows. */
  const [picking, setPicking] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [ordering, setOrdering] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  const field = fields.find((f) => f.key === picking) ?? null;
  const set = fields.filter((f) => f.value !== null);

  function open(next: boolean, key: string | null = null) {
    setAdding(next);
    setPicking(next ? key : null);
    // A text filter opens on what it says; a list opens unfiltered, with the chosen value marked.
    const f = fields.find((f) => f.key === key);
    setQuery(next && f?.kind === 'text' ? (f.value ?? '') : '');
  }
  function choose(key: string, value: string | null) {
    open(false);
    go({ [key]: value });
  }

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
      {set.map((f) => (
        <span key={f.key} className={chip}>
          <button
            type="button"
            className="cursor-pointer px-2 py-1.5 text-muted hover:text-ink"
            title={`Change ${f.label.toLowerCase()}`}
            onClick={() => open(true, f.key)}
          >
            {f.label}: <span className="text-ink">{f.valueLabel ?? f.value}</span>
          </button>
          <Link
            href={to({ [f.key]: null })}
            aria-label={`Remove the ${f.label.toLowerCase()} filter`}
            title="Remove"
            className="border-l border-rule px-1.5 py-1.5 text-muted hover:text-ink"
          >
            <X aria-hidden="true" className="size-3" />
          </Link>
        </span>
      ))}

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
                    aria-selected={f.value !== null}
                    onClick={() => open(true, f.key)}
                    className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-highlight focus:bg-highlight focus:outline-none"
                  >
                    {f.label}
                    {f.value !== null && <span className="truncate text-muted">{f.valueLabel ?? f.value}</span>}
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
                    choose(field.key, query.trim() || null);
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
                        if (e.key === 'Enter' && options[0]) choose(field.key, options[0].value);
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
                    onKeyDown={(e) => moveFocus(e, list.current, search.current)}
                    className="max-h-64 overflow-y-auto py-1"
                  >
                    {groups.map((g) => (
                      <div key={g}>
                        {g && <div className="px-3 pt-2 pb-1 text-[11px] tracking-wide text-faint uppercase">{g}</div>}
                        {options
                          .filter((o) => (o.group ?? '') === g)
                          .map((o) => (
                            <button
                              key={o.value}
                              type="button"
                              role="option"
                              aria-selected={o.value === field.value}
                              onClick={() => choose(field.key, o.value)}
                              className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-highlight focus:bg-highlight focus:outline-none"
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                {o.value === field.value && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
                                <span className="truncate">{o.label}</span>
                              </span>
                              {o.hint && <span className="shrink-0 text-muted">{o.hint}</span>}
                            </button>
                          ))}
                      </div>
                    ))}
                    {options.length === 0 && <p className="px-3 py-2 text-muted">Nothing by that name.</p>}
                  </div>
                </>
              )}
            </>
          )}
        </PopoverContent>
      </Popover>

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
          {fields.map((f) => (
            <label key={f.key} className="inline-flex items-center gap-1.5 text-muted">
              {f.label}
              {f.kind === 'choice' ? (
                <NativeSelect name={f.key} defaultValue={f.value ?? f.defaultValue ?? ''}>
                  {f.defaultValue === undefined && <option value="">Any</option>}
                  {f.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <Input name={f.key} defaultValue={f.value ?? ''} className="w-40 text-[13px]" />
              )}
            </label>
          ))}
          <Button type="submit" variant="link" className="text-[13px]">
            Show
          </Button>
        </form>
      </noscript>
    </div>
  );
}
