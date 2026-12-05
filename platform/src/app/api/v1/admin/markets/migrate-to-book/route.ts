import * as h from '@/server/api/book-migration-handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getBookMigration;
export const POST = h.postBookMigration;
export const { PUT, PATCH, DELETE } = methodNotAllowed('GET', 'POST');
