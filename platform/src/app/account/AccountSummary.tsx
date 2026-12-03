import { Tip } from '@/components/ui';
import { balance } from '@/lib/format';
import { INSTITUTION_MIN_ACCOUNTS, ownInstitutionHiddenText, type InstitutionHiddenReason } from '@/lib/settings';

/**
 * The settings page's head (#78): the account's name and handle, and beside them, in a column of their own, its
 * balance, email and institution one under the other. On a phone the column goes under the name.
 */
export function AccountSummary({
  displayName,
  handle,
  balanceMicro,
  email,
  institution,
  institutionHiddenReason = null,
  institutionMinAccounts = INSTITUTION_MIN_ACCOUNTS.default,
}: {
  displayName: string;
  handle: string;
  balanceMicro: bigint;
  email: string;
  institution: string | null;
  /** Why others don't see it (#343, #370): you hide it, or too few are from it. Hovering it says so. `null`: they do. */
  institutionHiddenReason?: InstitutionHiddenReason | null;
  /** The setting a hover text names when too few are from it. */
  institutionMinAccounts?: number;
}) {
  const hidden = institutionHiddenReason
    ? ownInstitutionHiddenText(institutionHiddenReason, institutionMinAccounts)
    : null;
  return (
    <section className="flex flex-wrap items-start gap-x-10 gap-y-5">
      <div className="min-w-0">
        <h1 className="text-3xl">
          <bdi>{displayName}</bdi>
        </h1>
        <p className="mt-1 font-mono text-sm text-muted">@{handle}</p>
      </div>
      <dl
        aria-label="Account"
        className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 border-rule font-sans text-sm sm:border-l sm:pt-1 sm:pl-10"
      >
        <dt className="text-muted">Balance</dt>
        <dd className="font-mono">{balance(balanceMicro)}</dd>
        <dt className="text-muted">Email</dt>
        <dd className="break-all">{email}</dd>
        {institution && (
          <>
            <dt className="text-muted">Institution</dt>
            <dd>
              {hidden === null ? (
                institution
              ) : (
                <Tip content={hidden}>
                  <span
                    tabIndex={0}
                    data-institution-hidden={institutionHiddenReason}
                    aria-label={`${institution}. ${hidden}`}
                    className="cursor-help underline decoration-dotted underline-offset-2"
                  >
                    {institution}
                  </span>
                </Tip>
              )}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}
