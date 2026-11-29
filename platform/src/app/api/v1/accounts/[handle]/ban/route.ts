import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getBan;
export const POST = h.postBan;
export const DELETE = h.deleteBan;
export const { PUT, PATCH } = methodNotAllowed('GET', 'POST', 'DELETE');
