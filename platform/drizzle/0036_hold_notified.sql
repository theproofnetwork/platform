ALTER TABLE "market_holds" ADD COLUMN "notified_at" timestamp with time zone;
-- Holds from before this column stay unmarked: their one mail may have failed, so the next settling pass
-- lists those markets that still wait in one mail (review of PR #119, 3).
