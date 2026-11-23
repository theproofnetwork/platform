import handler from 'vinext/server/fetch-handler';
import { createDb, createPool } from '@/db';
import { processOutbox } from '@/server/compute/outbox';
import { pruneUnconfirmedUsers } from '@/server/onboarding';
import { OperatorAlarms } from '@/server/verification/alarms';
import { settleDue } from '@/server/verification/outcome';

/** The web app Worker: the pages and API, and what runs on a schedule. */
const DAILY = '17 3 * * *';

const worker = {
  ...handler,
  async scheduled(event: { cron: string }): Promise<void> {
    const pool = createPool();
    const db = createDb(pool);
    try {
      if (event.cron === DAILY) {
        await pruneUnconfirmedUsers({}, db);
        return;
      }
      const admins = (process.env.ADMIN_EMAILS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await processOutbox(db, new OperatorAlarms(admins, process.env.BETTER_AUTH_URL ?? ''));
      await settleDue(null, db);
    } finally {
      await pool.end();
    }
  },
};

export default worker;
