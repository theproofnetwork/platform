import { cn } from './cn';
import { BoxHeading } from './Text';

/** A framed box for one self-contained tool (the trade box), with an optional small-caps title. */
export function Panel({
  title,
  className,
  children,
  ...props
}: React.ComponentProps<'div'> & { title?: React.ReactNode }) {
  return (
    <div className={cn('border border-frame bg-card p-3.5 font-sans text-sm', className)} {...props}>
      {title && <BoxHeading>{title}</BoxHeading>}
      {children}
    </div>
  );
}

/** A label on the left, a value on the right: one row of a panel's figures. */
export function KeyValue({
  label,
  children,
  className,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex justify-between gap-3 tabular-nums', className)}>
      <span className="text-muted">{label}</span>
      {children}
    </div>
  );
}
