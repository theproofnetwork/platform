import Link from 'next/link';
import { cn, Fine } from './ui';

/**
 * "<lead> you agree to the Terms and the Privacy notice", with both links:
 * beside every button that makes an account or lets an agent act for one
 * (issue #103). Darker than other fine print, since it is what people agree
 * to. Never a box to tick.
 */
export function TermsNotice({ lead, className }: { lead: string; className?: string }) {
  return (
    <Fine className={cn('text-muted', className)}>
      {lead} you agree to the{' '}
      <Link href="/terms" className="underline underline-offset-2">
        Terms
      </Link>{' '}
      and the{' '}
      <Link href="/privacy" className="underline underline-offset-2">
        Privacy notice
      </Link>
      .
    </Fine>
  );
}
