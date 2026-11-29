ALTER TYPE "public"."ledger_reason" ADD VALUE 'refund';--> statement-breakpoint
ALTER TYPE "public"."market_status" ADD VALUE 'voided';--> statement-breakpoint
CREATE TABLE "market_admin_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"market_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_id" uuid,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "market_admin_events_action" CHECK ("market_admin_events"."action" in ('paused', 'resumed', 'voided', 'void_refused'))
);
--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "paused_by" uuid;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "paused_for" text;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "voided_by" uuid;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "void_reason" text;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "market_admin_events" ADD CONSTRAINT "market_admin_events_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_admin_events" ADD CONSTRAINT "market_admin_events_actor_id_accounts_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "market_admin_events_market_idx" ON "market_admin_events" USING btree ("market_id","created_at");--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_paused_by_accounts_id_fk" FOREIGN KEY ("paused_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_voided_by_accounts_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "submissions_held_idx" ON "submissions" USING btree ("challenge_id","verifier_id") WHERE held_at is not null;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_pause_has_reason" CHECK (("markets"."paused_at" is null) = ("markets"."pause_reason" is null));--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_pause_has_cause" CHECK (("markets"."paused_at" is null) = ("markets"."paused_for" is null));--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_paused_for" CHECK ("markets"."paused_for" in ('admin', 'verifier', 'challenge'));--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_void_has_reason" CHECK (("markets"."voided_at" is null) = ("markets"."void_reason" is null));