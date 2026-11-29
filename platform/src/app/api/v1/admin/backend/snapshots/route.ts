import * as h from '@/server/api/admin-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getBackendSnapshots;
export const { POST, PUT, PATCH, DELETE } = methodNotAllowed('GET');
