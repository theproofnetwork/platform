import * as h from '@/server/api/source-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getChallengeSourceArchive;
export const { POST, PUT, PATCH, DELETE } = methodNotAllowed('GET');
