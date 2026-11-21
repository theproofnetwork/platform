/** The wordmark: "proofexchange ∎", in the body serif. A placeholder until there is a logo. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={`font-serif text-xl whitespace-nowrap text-ink sm:text-2xl ${className ?? ''}`}>
      proofexchange&nbsp;∎
    </span>
  );
}
