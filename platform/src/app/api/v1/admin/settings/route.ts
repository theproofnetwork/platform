import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getAdminSettings;
export const PATCH = h.patchAdminSettings;
export const { POST, PUT, DELETE } = methodNotAllowed('GET', 'PATCH');
