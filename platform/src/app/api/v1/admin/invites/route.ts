import * as h from '@/server/api/admin-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getInvites;
export const POST = h.postInvite;
export const { PUT, PATCH, DELETE } = methodNotAllowed('GET', 'POST');
