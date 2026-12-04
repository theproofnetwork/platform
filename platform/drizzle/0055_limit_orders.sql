ALTER TYPE "public"."ledger_reason" ADD VALUE 'escrow';--> statement-breakpoint
CREATE TABLE "resting_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"market_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"side" text NOT NULL,
	"limit_ticks" smallint NOT NULL,
	"size_micro" bigint NOT NULL,
	"remaining_micro" bigint NOT NULL,
	"escrow_micro" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"closed_for" text,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "resting_orders_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"idempotency_key" text,
	"via" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "resting_orders_outcome" CHECK ("resting_orders"."outcome" in ('yes', 'no')),
	CONSTRAINT "resting_orders_side" CHECK ("resting_orders"."side" in ('buy', 'sell')),
	CONSTRAINT "resting_orders_status" CHECK ("resting_orders"."status" in ('open', 'filled', 'cancelled')),
	CONSTRAINT "resting_orders_limit" CHECK ("resting_orders"."limit_ticks" between 1 and 99),
	CONSTRAINT "resting_orders_size" CHECK ("resting_orders"."size_micro" > 0 and "resting_orders"."remaining_micro" between 0 and "resting_orders"."size_micro"),
	CONSTRAINT "resting_orders_filled" CHECK (("resting_orders"."status" = 'filled') = ("resting_orders"."remaining_micro" = 0) or "resting_orders"."status" = 'cancelled'),
	CONSTRAINT "resting_orders_closed" CHECK (("resting_orders"."status" = 'open') = ("resting_orders"."closed_at" is null)),
	CONSTRAINT "resting_orders_closed_for" CHECK (("resting_orders"."status" = 'cancelled') = ("resting_orders"."closed_for" is not null)),
	CONSTRAINT "resting_orders_escrow" CHECK ("resting_orders"."escrow_micro" = case when "resting_orders"."status" = 'open' and "resting_orders"."side" = 'buy' then ("resting_orders"."limit_ticks" * "resting_orders"."remaining_micro" + 99) / 100 else 0 end)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "resting_order_id" uuid;--> statement-breakpoint
ALTER TABLE "resting_orders" ADD CONSTRAINT "resting_orders_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resting_orders" ADD CONSTRAINT "resting_orders_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "resting_orders_open_market_idx" ON "resting_orders" USING btree ("market_id","seq") WHERE "resting_orders"."status" = 'open';--> statement-breakpoint
CREATE INDEX "resting_orders_open_account_idx" ON "resting_orders" USING btree ("account_id","market_id") WHERE "resting_orders"."status" = 'open';--> statement-breakpoint
CREATE INDEX "resting_orders_account_created_idx" ON "resting_orders" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "resting_orders_seq_key" ON "resting_orders" USING btree ("seq");--> statement-breakpoint
CREATE UNIQUE INDEX "resting_orders_account_idempotency_key" ON "resting_orders" USING btree ("account_id","idempotency_key") WHERE idempotency_key is not null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_resting_order_id_resting_orders_id_fk" FOREIGN KEY ("resting_order_id") REFERENCES "public"."resting_orders"("id") ON DELETE set null ON UPDATE no action;