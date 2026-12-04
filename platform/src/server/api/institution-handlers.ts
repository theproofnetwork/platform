import { institutionPath } from '@/lib/institutions';
import { userPath } from '@/lib/paths';
import { authenticate, requireAuth } from '../auth';
import { findInstitution, institutionRanking } from '../institution-stats';
import { setLogoBlock } from '../institution-logos';
import { pageUrl } from '../site';
import { ApiError } from './errors';
import { parseBody, parseParam, parseQuery, respond, route } from './http';
import * as S from './institution-schemas';
import { Ref } from './schemas';

/** `GET /institutions` and `GET /institutions/{name}` (#362): the institutions the ranking shows, against each other. */

/** The ranking of institutions, by total gain unless asked otherwise. */
export const getInstitutions = route(async (req) => {
  const principal = await authenticate(req);
  const q = parseQuery(req, S.InstitutionsQuery);
  const items = (await institutionRanking(q.sort, q.order)).map((r) => ({
    ...r,
    url: pageUrl(institutionPath(r.name)),
  }));
  return respond(S.InstitutionRanking, { sort: q.sort, order: q.order, items }, { principal });
});

/** One institution. An institution the ranking doesn't show answers as one that doesn't exist. */
export const getInstitution = route(async (req, params) => {
  const principal = await authenticate(req);
  const name = parseParam(params.name, Ref, 'name');
  const found = await findInstitution(name);
  if (!found) throw new ApiError(404, 'not_found', 'no such institution');
  const best = found.best && { ...found.best, url: pageUrl(userPath(found.best.handle)) };
  return respond(S.Institution, { ...found, best, url: pageUrl(institutionPath(found.name)) }, { principal });
});

/**
 * Blocks an institution's icon, or allows it again (`reason: null`): admins only. The name may be any institution the
 * ranking shows; a blocked icon is never served and never fetched again (`server/institution-logos.ts`).
 */
export const putInstitutionLogoBlock = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const name = parseParam(params.name, Ref, 'name');
  const { reason } = await parseBody(req, S.BlockInstitutionLogoRequest);
  return respond(S.InstitutionLogoBlock, await setLogoBlock(name, reason, principal.account.id), { principal });
});
