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

/**
 * The home page: "How it works" while it is left open (`intro`), so the list doesn't jump down when it arrives; then
 * the search bar, the tags row and two columns of cards.
 */
export function MarketsSkeleton({ intro }: { intro: boolean }) {
  return (
    <main>
      <Loading>
        {intro ? (
          <div className="mb-6">
            <Bar className="mx-auto h-10 w-2/3 max-w-md" />
            <Bar className="mx-auto mt-2 h-5 w-1/2 max-w-sm" />
            <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {Array.from({ length: 4 }, (_, i) => (
                <Bar key={i} className="h-52" />
              ))}
            </div>
            <Bar className="mx-auto mt-4 h-4 w-28" />
          </div>
        ) : (
          <Bar className="mx-auto mb-6 h-5 w-28" />
        )}
        <div className="flex gap-2">
          <Bar className="h-10 flex-1" />
          <Bar className="h-10 w-20" />
        </div>
        <Bar className="mt-3 mb-4 h-4 w-48" />
        <ul className="grid gap-3 md:grid-cols-2">
          {Array.from({ length: 6 }, (_, i) => (
            <CardSkeleton key={i} />
          ))}
        </ul>
      </Loading>
    </main>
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
