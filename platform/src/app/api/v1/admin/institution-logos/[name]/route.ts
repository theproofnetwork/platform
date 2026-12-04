import * as h from '@/server/api/institution-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const PUT = h.putInstitutionLogoBlock;
export const { GET, POST, PATCH, DELETE } = methodNotAllowed('PUT');
