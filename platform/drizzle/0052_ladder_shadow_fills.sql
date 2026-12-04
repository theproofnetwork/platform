CREATE TABLE "maker_shadow_fills" (
	"order_id" uuid PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"position_micro" bigint NOT NULL,
	"lmsr_cost_micro" bigint NOT NULL,
	"ladder_cost_micro" bigint,
	"ladder_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "maker_shadow_fills" ADD CONSTRAINT "maker_shadow_fills_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maker_shadow_fills" ADD CONSTRAINT "maker_shadow_fills_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "maker_shadow_fills_market_seq_key" ON "maker_shadow_fills" USING btree ("market_id","seq");