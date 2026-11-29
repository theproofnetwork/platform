ALTER TABLE "market_admin_events" ADD COLUMN "actor_has_stake" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "market_admin_events" ADD COLUMN "shortfall_micro" bigint;--> statement-breakpoint
ALTER TABLE "market_admin_events" ADD COLUMN "max_shortfall_micro" bigint;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "pause_alarmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "pause_extension_ms" bigint DEFAULT 0 NOT NULL;