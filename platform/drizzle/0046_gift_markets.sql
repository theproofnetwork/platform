ALTER TABLE "accounts" ADD COLUMN "free_market_creations" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "collateral_sponsor_id" uuid;--> statement-breakpoint
ALTER TABLE "pending_markets" ADD COLUMN "require_gift" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_collateral_sponsor_id_accounts_id_fk" FOREIGN KEY ("collateral_sponsor_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "markets_collateral_sponsor_idx" ON "markets" USING btree ("collateral_sponsor_id") WHERE "markets"."collateral_sponsor_id" is not null;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_free_market_creations_not_negative" CHECK ("accounts"."free_market_creations" >= 0);--> statement-breakpoint
UPDATE "accounts" AS a
SET "free_market_creations" = 0
WHERE a."is_house" OR a."is_platform" OR a."is_admin"
   OR EXISTS (SELECT 1 FROM "markets" AS m WHERE m."created_by" = a."id");
