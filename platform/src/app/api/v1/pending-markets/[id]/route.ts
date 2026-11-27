import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getPendingMarket;
export const DELETE = h.deletePendingMarket;
export const { POST, PUT, PATCH } = methodNotAllowed('GET', 'DELETE');
