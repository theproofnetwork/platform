ALTER TABLE "accounts" ADD COLUMN "max_open_runs" integer DEFAULT 10;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_max_open_runs_not_negative" CHECK ("accounts"."max_open_runs" >= 0);--> statement-breakpoint
-- qedmarket seeds many markets: no limit for it (#249).
UPDATE "accounts" SET "max_open_runs" = NULL WHERE "is_platform";
