import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getAdminBookFade;
export const PATCH = h.patchAdminBookFade;
export const { POST, PUT, DELETE } = methodNotAllowed('GET', 'PATCH');
