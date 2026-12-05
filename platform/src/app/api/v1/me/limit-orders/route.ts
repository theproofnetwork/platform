import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getMyLimitOrders;
export const DELETE = h.deleteMyLimitOrders;
export const { POST, PUT, PATCH } = methodNotAllowed('GET', 'DELETE');
