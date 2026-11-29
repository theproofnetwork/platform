import { requireAuth } from '../auth';
import { adminArchives, adminImages, adminJobs, adminNodes, adminOverview, adminSnapshots } from '../admin-board';
import * as A from './admin-schemas';
import { parseQuery, respond, route } from './http';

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
