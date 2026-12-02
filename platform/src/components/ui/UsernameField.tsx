/**
 * The account's email, for password managers, on a form that only sets a password (#263): they save the new password
 * under this username. Invisible but rendered, not `hidden` or `display: none`, which 1Password, Bitwarden and Chrome
 * skip; out of the tab order and the accessibility tree, and read-only, so nobody can type into it.
 */
export function UsernameField({ email }: { email: string }) {
  return (
    <input
      type="email"
      name="email"
      id="username"
      value={email}
      readOnly
      tabIndex={-1}
      aria-hidden="true"
      autoComplete="username"
      className="pointer-events-none absolute h-px w-px overflow-hidden opacity-0 [clip:rect(0,0,0,0)]"
    />
  );
}
