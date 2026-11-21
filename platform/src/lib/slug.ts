/** A URL slug from a title: lower case, `a-z0-9-`, at most 60 characters. */
export function slugify(title: string, fallback = 'item'): string {
  const base = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return base || fallback;
}
