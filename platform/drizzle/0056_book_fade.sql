CREATE TABLE "book_fade_events" (
	"market_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"order_count" integer NOT NULL,
	"reference_ticks" integer,
	"levels" jsonb NOT NULL,
	"layer" jsonb,
	"stale_cost_micro" bigint,
	"reserve_before_micro" bigint NOT NULL,
	"reserve_after_micro" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "book_fade_events_market_id_seq_pk" PRIMARY KEY("market_id","seq")
);
--> statement-breakpoint
ALTER TABLE "book_fade_events" ADD CONSTRAINT "book_fade_events_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;