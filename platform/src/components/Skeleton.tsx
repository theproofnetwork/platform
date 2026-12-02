/**
 * Placeholders shown while a page's data streams in (#289): the frame goes out at once, these stand in for what is
 * still being read, and the content replaces them in place. Grey blocks the size of what they stand for, so nothing
 * jumps when it arrives. Screen readers hear "Loading" once, not each block.
 */

/** One grey block. */
export function Bar({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`block animate-pulse bg-highlight ${className}`} />;
}

/** Wraps a placeholder: busy, with a single label for assistive technology. */
function Loading({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label="Loading" className={className}>
      {children}
    </div>
  );
}

/** A card in a list of markets (`ProblemCard`, wide). */
function CardSkeleton() {
  return (
    <li className="border border-rule bg-card p-4">
      <Bar className="h-5 w-3/4" />
      <Bar className="mt-2 h-4 w-1/2" />
      <Bar className="mt-4 h-16 w-full" />
    </li>
  );
}

/** A list of markets, two columns of cards, while it is read. */
export function ListSkeleton() {
  return (
    <Loading>
      <ul className="grid gap-3 md:grid-cols-2">
        {Array.from({ length: 6 }, (_, i) => (
          <CardSkeleton key={i} />
        ))}
      </ul>
    </Loading>
  );
}

/** A problem's page: its question, the chart beside the trade box, then the discussion. */
export function ProblemSkeleton() {
  return (
    <Loading>
      <Bar className="h-8 w-2/3" />
      <Bar className="mt-2 h-4 w-1/3" />
      <div className="mt-6 grid gap-6 md:grid-cols-[1fr_320px]">
        <Bar className="h-72 w-full" />
        <Bar className="h-72 w-full" />
      </div>
      <Bar className="mt-8 h-5 w-40" />
      <Bar className="mt-3 h-24 w-full" />
    </Loading>
  );
}

/** Lines of text, while they are read: a paragraph, a list's rows. */
export function LinesSkeleton({ lines = 3, className = '' }: { lines?: number; className?: string }) {
  return (
    <Loading className={className}>
      {Array.from({ length: lines }, (_, i) => (
        <Bar key={i} className={`h-4 ${i === lines - 1 ? 'w-2/3' : 'w-full'} ${i ? 'mt-2.5' : ''}`} />
      ))}
    </Loading>
  );
}

/** A table, while it is read: its heading row and rows of the same height. */
export function TableSkeleton({ rows = 10, className = '' }: { rows?: number; className?: string }) {
  return (
    <Loading className={className}>
      <Bar className="h-5 w-full" />
      {Array.from({ length: rows }, (_, i) => (
        <Bar key={i} className="mt-3 h-6 w-full" />
      ))}
    </Loading>
  );
}

/** One block of the given size, while it is read: a chart, a form, a box. */
export function BlockSkeleton({ className }: { className: string }) {
  return (
    <Loading>
      <Bar className={className} />
    </Loading>
  );
}
