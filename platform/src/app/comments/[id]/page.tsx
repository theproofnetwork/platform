import { notFound, redirect } from 'next/navigation';
import { commentOnProblemPath, UUID } from '@/lib/paths';
import { getCommentEntry } from '@/server/comments';

export const dynamic = 'force-dynamic';

/**
 * A comment's permalink (issue #18), and its canonical URL (the API's `url`,
 * what link recording reads). A person following it lands on the problem's
 * page with the comment's thread loaded and the comment highlighted (issue
 * #37), whichever page of the discussion it is on. `GET /api/v1/comments/{id}`
 * and `/comments/{id}/thread` give the same.
 */
export default async function CommentPage({ params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id.toLowerCase();
  const c = UUID.test(id) ? await getCommentEntry(id) : null;
  if (!c) notFound();
  redirect(commentOnProblemPath(c.problem.slug, c.id));
}
