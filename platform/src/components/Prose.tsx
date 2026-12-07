import { cn, SectionHeading } from './ui';

/*
 * The building blocks of a page of running text (`/about`, `/privacy`): a
 * column as wide as every other page (#243) whose text keeps a readable line length, section headings, paragraphs,
 * lists and inline links.
 */

export function ProsePage({
  title,
  subtitle,
  intro,
  aside,
  centered = false,
  justified = false,
  children,
}: {
  title: string;
  /** A line under the title, small (`/about`). */
  subtitle?: React.ReactNode;
  intro?: React.ReactNode;
  /** A small link at the right of the title, on its line (`/about`: the changelog). */
  aside?: React.ReactNode;
  /** The column in the middle of the page rather than at its left edge (`/about`). */
  centered?: boolean;
  /** Paragraphs justified, hyphenated where words would leave wide gaps (`/about`). */
  justified?: boolean;
  children: React.ReactNode;
}) {
  return (
    <main className={cn('max-w-[75ch]', centered && 'mx-auto', justified && '[&_p]:text-justify [&_p]:hyphens-auto')}>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4">
        <h1 className="font-serif text-[26px] leading-tight font-normal">{title}</h1>
        {aside && <div className="font-sans text-[13px] text-muted">{aside}</div>}
      </div>
      {subtitle && <p className="mt-1 font-serif text-[15px] text-subtle italic">{subtitle}</p>}
      {intro && <p className="mt-4 leading-relaxed">{intro}</p>}
      {children}
    </main>
  );
}

export function ProseSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <SectionHeading as="h2" className="mt-8">
        {title}
      </SectionHeading>
      <div className="mt-2 space-y-3 leading-relaxed">{children}</div>
    </section>
  );
}

export function ProseList({ className, ...props }: React.ComponentProps<'ul'>) {
  return <ul className={cn('list-disc space-y-1.5 pl-5', className)} {...props} />;
}

export function ProseLink({ className, ...props }: React.ComponentProps<'a'>) {
  return <a className={cn('underline underline-offset-2 hover:text-ink', className)} {...props} />;
}
