import { cn, SectionHeading } from './ui';

/*
 * The building blocks of a page of running text (`/about`, `/privacy`): a
 * column as wide as every other page (#243) whose text keeps a readable line length, section headings, paragraphs,
 * lists and inline links.
 */

export function ProsePage({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <main className="max-w-[75ch]">
      <h1 className="mt-2 font-serif text-[26px] leading-tight font-normal">{title}</h1>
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
