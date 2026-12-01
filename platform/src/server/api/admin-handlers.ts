import { requireAuth } from '../auth';
import { adminArchives, adminImages, adminJobs, adminNodes, adminOverview, adminSnapshots } from '../admin-board';
import { createInvite, findInvite, listInvites, revokeInvite, type InviteView } from '../invites';
import * as A from './admin-schemas';
import { parseBody, parseParam, parseQuery, respond, route } from './http';
import { Id } from './schemas';

/**
 * The admin board's endpoints (issue #81): what the verification backend is
 * doing. Admins only, and read only. `/admin` shows the same.
 */

export const getBackend = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(A.AdminOverview, await adminOverview(), { principal });
});

export const getBackendNodes = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(A.AdminNodeList, await adminNodes(parseQuery(req, A.AdminNodeQuery)), { principal });
});

export const getBackendJobs = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(A.AdminJobList, await adminJobs(parseQuery(req, A.AdminJobQuery)), { principal });
});

export const getBackendArchives = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(A.AdminArchiveList, await adminArchives(parseQuery(req, A.AdminPageQuery)), { principal });
});

export const getBackendSnapshots = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(A.AdminSnapshotList, await adminSnapshots(parseQuery(req, A.AdminSnapshotQuery)), { principal });
});

export const getBackendImages = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(A.AdminImageList, await adminImages(parseQuery(req, A.AdminPageQuery)), { principal });
});

// -- invites (issue #276) ------------------------------------------------------

/** An invite as `A.AdminInvite` shows it: handles, never account ids. */
export function presentInvite(invite: InviteView) {
  return {
    id: invite.id,
    email: invite.email,
    institution: invite.institution,
    state: invite.state,
    invitedBy: invite.invitedByHandle,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    usedAt: invite.usedAt,
    usedBy: invite.usedByHandle,
    revokedAt: invite.revokedAt,
  };
}

export const getInvites = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const { state } = parseQuery(req, A.AdminInviteQuery);
  const items = await listInvites({ state });
  return respond(A.AdminInviteList, { items: items.map(presentInvite) }, { principal });
});

export const postInvite = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, A.AdminInviteRequest);
  const invite = await createInvite(
    { email: body.email, institution: body.institution, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null },
    principal.account.id,
  );
  return respond(A.AdminInvite, presentInvite((await findInvite(invite.id))!), { status: 201, principal });
});

export const postInviteRevoke = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const id = parseParam(params.id, Id, 'id');
  await revokeInvite(id, principal.account.id);
  return respond(A.AdminInvite, presentInvite((await findInvite(id))!), { principal });
});
