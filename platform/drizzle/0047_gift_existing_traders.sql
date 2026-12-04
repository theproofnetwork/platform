-- Custom SQL migration file, put your code below! --
-- Give the introductory gift to traders who have no credits and never redeemed a gift.
UPDATE "accounts" AS a
SET "free_market_creations" = 1
WHERE a."free_market_creations" = 0
  AND NOT a."is_house"
  AND NOT a."is_platform"
  AND NOT a."is_admin"
  AND a."deleted_at" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "markets" AS m
    WHERE m."created_by" = a."id" AND m."collateral_sponsor_id" IS NOT NULL
  );
