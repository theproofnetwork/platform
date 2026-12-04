/**
 * Where to read about a verifier's container image (#227). Only `ghcr.io` is GitHub's, and its package page is at a
 * fixed address; the other registries a verifier may use (`docker.io`, `quay.io`, ...) put theirs elsewhere, so they
 * get no link rather than a guess.
 */

/**
 * `ghcr.io/<org>/<name>[:tag][@sha256:...]`. Lowercase, as an image reference is (`PinnedImage` in `locators.ts`).
 * The name may have more path segments (`ghcr.io/org/team/tool`).
 */
const GHCR =
  /^ghcr\.io\/([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9._/-]*)(?::[A-Za-z0-9_][A-Za-z0-9._-]*)?(?:@sha256:[0-9a-f]{64})?$/;

/**
 * The package's page on GitHub: `github.com/orgs/<org>/packages/container/package/<name>`; null for an image
 * on another registry or one that doesn't parse. Written for organizations, as ours is: an image a person owns
 * (`ghcr.io/<user>/...`) has its page under `/users/` instead, which an image name doesn't tell apart, so that
 * link may not open.
 */
export function imagePackageUrl(image: string): string | null {
  const m = GHCR.exec(image);
  if (!m) return null;
  const [, org, name] = m;
  // `.` and `..` as a path segment would change the address.
  if (name.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  return `https://github.com/orgs/${org}/packages/container/package/${encodeURIComponent(name)}`;
}
