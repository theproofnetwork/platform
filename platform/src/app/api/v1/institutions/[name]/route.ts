import * as h from '@/server/api/institution-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getInstitution;
export const { POST, PUT, PATCH, DELETE } = methodNotAllowed('GET');
