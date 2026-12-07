/**
 * The label for the git describe output stamped into GIT_DESCRIBE by vite.config.ts.
 * It shows the tag, adds the number of commits since the tag when ahead, and adds
 * an asterisk for a dirty checkout.
 */
export function releaseLabelFrom(describe: string | null | undefined): string | null {
  const tagged = /^(v[0-9][^\s]*)-(\d+)-g[0-9a-f]{4,40}(-dirty)?$/.exec(describe?.trim() ?? '');
  if (!tagged) return null;
  const [, tag, ahead, dirty] = tagged;
  return `${ahead === '0' ? tag : `${tag}+${ahead}`}${dirty ? '*' : ''}`;
}
