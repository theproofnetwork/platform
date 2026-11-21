/**
 * Where the generated migrations live (`npm run db:generate` writes them).
 * Migrations are a separate deploy step, never run when the service starts
 * (as in acceptodds).
 */
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));
