ALTER TYPE "public"."ledger_reason" ADD VALUE 'redeem';--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "redeemed_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_redeemed_not_negative" CHECK ("orders"."redeemed_micro" >= 0);