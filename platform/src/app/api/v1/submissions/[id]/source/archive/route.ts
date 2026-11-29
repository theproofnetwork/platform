import * as h from '@/server/api/source-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getSubmissionSourceArchive;
export const { POST, PUT, PATCH, DELETE } = methodNotAllowed('GET');
