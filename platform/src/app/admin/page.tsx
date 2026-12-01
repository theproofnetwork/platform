import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { adminArchives, adminImages, adminJobs, adminNodes, adminOverview, adminSnapshots } from '@/server/admin-board';
import { presentInvite } from '@/server/api/admin-handlers';
import { toWire } from '@/server/api/http';
import { listInvites } from '@/server/invites';
import { viewerFromHeaders } from '@/server/auth';
import { AdminBoard, type AdminBoardData, type AdminBoardQuery } from './AdminBoard';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Admin board · qedmarket', robots: { index: false } };

/** Rows per list. */
const PAGE = 50;

type Params = Record<string, string | string[] | undefined>;

function one(params: Params, name: string): string | undefined {
  const v = params[name];
  const s = Array.isArray(v) ? v[0] : v;
  // An opaque cursor is short; anything else is ignored rather than passed on.
  return s && s.length <= 512 ? s : undefined;
}

/**
 * `/admin`, for admins only (issue #81): what the verification backend is
 * doing. Reads what `GET /api/v1/admin/backend…` returns, with the same
 * functions. Anyone else gets a 404, so the page doesn't say it exists.
 */
export default async function AdminPage({ searchParams }: { searchParams: Promise<Params> }) {
  const viewer = await viewerFromHeaders(await headers());
  if (!viewer) redirect('/sign-in?next=%2Fadmin');
  // As `requireAuth(req, 'admin')`: a banned admin can't use admin endpoints either.
  if (!viewer.isAdmin || viewer.account.bannedAt !== null) notFound();

  const params = await searchParams;
  const query: AdminBoardQuery = {
    nodes: one(params, 'nodes') === 'all' ? 'all' : 'active',
    jobs: one(params, 'jobs') === 'ended' ? 'ended' : 'open',
    snapshots: one(params, 'snapshots') === 'challenge' ? 'challenge' : 'submission',
    cursors: {
      nodes: one(params, 'nodesCursor'),
      jobs: one(params, 'jobsCursor'),
      archives: one(params, 'archivesCursor'),
      snapshots: one(params, 'snapshotsCursor'),
      images: one(params, 'imagesCursor'),
    },
  };
  const { cursors } = query;
  const [overview, nodes, jobs, archives, snapshots, images, invites] = await Promise.all([
    adminOverview(),
    adminNodes({ state: query.nodes, cursor: cursors.nodes, limit: PAGE }),
    adminJobs({ state: query.jobs, cursor: cursors.jobs, limit: PAGE }),
    adminArchives({ cursor: cursors.archives, limit: PAGE }),
    adminSnapshots({ kind: query.snapshots, cursor: cursors.snapshots, limit: PAGE }),
    adminImages({ cursor: cursors.images, limit: PAGE }),
    listInvites(),
  ]);
  // The API's wire form: what the board reads.
  const data = toWire({ overview, nodes, jobs, archives, snapshots, images }) as AdminBoardData;
  const inviteItems = toWire(invites.map(presentInvite)) as Parameters<typeof AdminBoard>[0]['invites'];
  return <AdminBoard data={data} query={query} invites={inviteItems} />;
}
