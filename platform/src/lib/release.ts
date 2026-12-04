import { REPOSITORY_URL } from './links';

/**
 * What the header says about the running site: the version (`null` when no tag is known) and where the link goes
 * on GitHub.
 */
export interface Release {
  label: string | null;
  href: string;
}

/** No version known (no tag `v…` reaches the build, `next dev`, or a build with no git): the plain link to the repository. */
export const NO_RELEASE: Release = { label: null, href: REPOSITORY_URL };

/**
 * The release a build is, from its `git describe --tags --match 'v[0-9]*' --long --always [--dirty]`
 * (`vite.config.ts` stamps it as `GIT_DESCRIBE`).
 *
 * - `v0.2.0-0-g1a2b3c4`: exactly the tag: `v0.2.0`, linking to the tag.
 * - `v0.2.0-14-g1a2b3c4`: 14 commits after it: `v0.2.0+14`, linking to the commit.
 * - a `-dirty` suffix (a checkout with uncommitted changes) adds `*` and links to the commit.
 *
 * With no tag (tags are not used consistently yet), or text that is not describe output, there is no version:
 * the plain link to the repository.
 */
export function releaseFrom(describe: string | null | undefined): Release {
  const tagged = /^(v[0-9][^\s]*)-(\d+)-g([0-9a-f]{4,40})(-dirty)?$/.exec(describe?.trim() ?? '');
  if (!tagged) return NO_RELEASE;
  const [, tag, ahead, sha, dirty] = tagged;
  const exact = ahead === '0' && !dirty;
  return {
    label: `${ahead === '0' ? tag : `${tag}+${ahead}`}${dirty ? '*' : ''}`,
    href: exact ? `${REPOSITORY_URL}/releases/tag/${tag}` : `${REPOSITORY_URL}/commit/${sha}`,
  };
}
