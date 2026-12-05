-- Take a stable view of balances and open sponsorships while moving them.
LOCK TABLE "markets", "accounts" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- Keep the existing official account and its login. Free the reserved handle if a pre-reservation trader has it.
UPDATE "accounts"
SET "handle" = 'former-qedmarket-' || left(replace("id"::text, '-', ''), 12)
WHERE "handle" = 'qedmarket' AND NOT "is_platform";
--> statement-breakpoint
INSERT INTO "accounts" ("handle", "display_name", "is_platform", "free_market_creations", "max_open_runs")
SELECT 'qedmarket', 'qedmarket', true, 0, NULL
WHERE NOT EXISTS (SELECT 1 FROM "accounts" WHERE "is_platform");
--> statement-breakpoint
-- Preserve past settlements. The new treasury takes over the old treasury's cash and its stake in open gifts.
UPDATE "markets" AS m
SET "collateral_sponsor_id" = platform."id"
FROM "accounts" AS legacy, "accounts" AS platform
WHERE legacy."handle" = 'house:treasury' AND platform."is_platform"
  AND m."collateral_sponsor_id" = legacy."id" AND m."status" = 'open';
--> statement-breakpoint
WITH balances AS MATERIALIZED (
  SELECT legacy."id" AS legacy_id, platform."id" AS platform_id, legacy."balance_micro" AS amount
  FROM "accounts" AS legacy, "accounts" AS platform
  WHERE legacy."handle" = 'house:treasury' AND platform."is_platform" AND legacy."balance_micro" <> 0
), movements AS (
  SELECT legacy_id AS account_id, -amount AS delta FROM balances
  UNION ALL
  SELECT platform_id, amount FROM balances
), updated AS (
  UPDATE "accounts" AS a
  SET "balance_micro" = a."balance_micro" + m.delta
  FROM movements AS m
  WHERE a."id" = m.account_id
  RETURNING a."id", m.delta
)
INSERT INTO "ledger_entries" ("account_id", "delta_micro", "reason")
SELECT "id", delta, 'adjustment' FROM updated;
