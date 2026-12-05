import * as h from '@/server/api/handlers';
import { methodNotAllowed } from '@/server/api/http';

export const dynamic = 'force-dynamic';

export const GET = h.getTimelineSnapshot;
export const POST = h.postTimelinePreview;
export const { PUT, PATCH, DELETE } = methodNotAllowed('GET', 'POST');
