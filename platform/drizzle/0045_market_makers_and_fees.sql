ALTER TYPE "public"."ledger_reason" ADD VALUE 'fee';--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "maker" text DEFAULT 'lmsr' NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "fee_pot_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "creator_fee_share_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "fee_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_updated_by_accounts_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_fee_pot_not_negative" CHECK ("markets"."fee_pot_micro" >= 0);--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_creator_fee_share" CHECK ("markets"."creator_fee_share_bps" between 0 and 5000);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_fee_not_negative" CHECK ("orders"."fee_micro" >= 0);