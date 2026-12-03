import { institutionPath } from '@/lib/institutions';
import { userPath } from '@/lib/paths';
import { authenticate } from '../auth';
import { findInstitution, institutionRanking } from '../institution-stats';
import { pageUrl } from '../site';
import { ApiError } from './errors';
import { parseParam, parseQuery, respond, route } from './http';
import * as S from './institution-schemas';
import { Ref } from './schemas';

/** `GET /institutions` and `GET /institutions/{name}` (#362): the institutions the ranking shows, against each other. */

/** The ranking of institutions, by average gain per trader unless asked otherwise. */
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
