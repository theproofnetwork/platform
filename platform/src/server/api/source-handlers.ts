import { authenticate, type Principal } from '../auth';
import {
  archiveStream,
  findChallengeRow,
  findSubmissionRow,
  openArchive,
  readArchived,
  sourceListing,
  type SourceOwner,
} from '../sources';
import { ApiError } from './errors';
import { parseParam, parseQuery, respond, route } from './http';
import * as S from './schemas';

/**
 * `GET /challenges/{id}/source`, `/submissions/{id}/source` and their `file` and `archive` (#148): qedmarket's own
 * browsable copy of the repository. A file is sent as plain text to save, never as anything a browser renders.
 */

type Of = SourceOwner['of'];

async function ownerOf(of: Of, params: Record<string, string | string[]>, principal: Principal | null) {
  const id = parseParam(params.id, S.Id, 'id');
  if (of === 'challenge') {
    const row = await findChallengeRow(id);
    if (!row) throw new ApiError(404, 'not_found', 'no such challenge');
    return { of, row } as const;
  }
  const viewer = principal && { accountId: principal.account.id, admin: principal.scopes.includes('admin') };
  const row = await findSubmissionRow(id, viewer);
  if (!row) throw new ApiError(404, 'not_found', 'no such submission');
  if (row === 'hidden') {
    throw new ApiError(
      403,
      'source_private',
      'its source is shown to everyone once it passes; until then to its submitter',
    );
  }
  return { of, row } as const;
}

/** Only these characters in a file name a browser offers to save; the rest as `filename*`. */
function disposition(name: string): string {
  const plain = name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || 'file';
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name.slice(0, 200))}`;
}

const SAVE_ONLY = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};

const listing = (of: Of) =>
  route(async (req, params) => {
    const principal = await authenticate(req);
    const owner = await ownerOf(of, params, principal);
    return respond(S.SourceListing, await sourceListing(owner), { principal });
  });

const file = (of: Of) =>
  route(async (req, params) => {
    const principal = await authenticate(req);
    const { row } = await ownerOf(of, params, principal);
    const { path } = parseQuery(req, S.SourceFileQuery);
    const archive = row.sourcesSha256 ? await openArchive(row.sourcesSha256) : null;
    if (!archive) throw new ApiError(404, 'not_found', 'no browsable copy of this repository was kept');
    const found = await readArchived(archive, path);
    if (!found) throw new ApiError(404, 'not_found', 'no such file in the copy, or it isn’t shown');
    return new Response(found.bytes as BodyInit, {
      headers: {
        ...SAVE_ONLY,
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': disposition(path.split('/').pop() ?? path),
      },
    });
  });

const archive = (of: Of) =>
  route(async (req, params) => {
    const principal = await authenticate(req);
    const { row } = await ownerOf(of, params, principal);
    const opened = row.sourcesSha256 ? await openArchive(row.sourcesSha256) : null;
    const stream = opened && archiveStream(opened.sha256);
    if (!stream) throw new ApiError(404, 'not_found', 'no browsable copy of this repository was kept');
    const name = `${(row.repoUrl ?? of).replace(/^https:\/\/github\.com\//, '').replace('/', '-')}-${(row.commit ?? '').slice(0, 7)}.tar`;
    return new Response(stream, {
      headers: { ...SAVE_ONLY, 'Content-Type': 'application/x-tar', 'Content-Disposition': disposition(name) },
    });
  });

export const getChallengeSource = listing('challenge');
export const getChallengeSourceFile = file('challenge');
export const getChallengeSourceArchive = archive('challenge');
export const getSubmissionSource = listing('submission');
export const getSubmissionSourceFile = file('submission');
export const getSubmissionSourceArchive = archive('submission');
