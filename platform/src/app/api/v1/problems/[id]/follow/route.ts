import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getFollow;
export const PUT = h.putFollow;
export const DELETE = h.deleteFollow;
export const { POST, PATCH } = methodNotAllowed('GET', 'PUT', 'DELETE');
