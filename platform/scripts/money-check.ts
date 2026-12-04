import 'dotenv/config';
import { parseArgs } from 'node:util';
import { getPool } from '@/db';
import { checkMoney, formatMoneyReport } from '@/server/money-check';

/**
 * Sum the ledger, compare it with what the accounts hold, and print the difference (issue #363, `MONEY.md`).
 * Read-only. Exit code 0 when the books agree, 1 when they do not, 2 when the check could not run.
 *
 *   npm run money:check
 *   npm run money:check -- --json
 *   npm run money:check -- --database-url postgres://...
 *
 * Run it after a deploy and after any change to the money code. Nothing runs it on a schedule yet.
 */
async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      json: { type: 'boolean' },
      'database-url': { type: 'string' },
    },
  });
  if (values['database-url']) process.env.DATABASE_URL = values['database-url'];
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  try {
    const report = await checkMoney();
    // Amounts are bigints: as strings in JSON, which has no integer wide enough.
    console.log(
      values.json
        ? JSON.stringify(report, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2)
        : formatMoneyReport(report),
    );
    return report.problems.length === 0 ? 0 : 1;
  } finally {
    await getPool().end();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  },
);
