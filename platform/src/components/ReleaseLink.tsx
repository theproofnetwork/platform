import Link from 'next/link';
import { changelogPath } from '@/lib/nav';

/** The running version links to the changelog when the build has a release label. */
export function ReleaseLink({ label }: { label: string | null }) {
  if (!label) return null;
  return (
    <Link
      href={changelogPath}
      title={`What changed in ${label}`}
      className="font-mono text-xs whitespace-nowrap text-ink/55 hover:text-ink max-sm:hidden"
    >
      {label}
    </Link>
  );
}
