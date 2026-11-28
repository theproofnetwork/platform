CREATE TABLE "account_ban_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_id" uuid,
	"reason" text,
	"previous_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_ban_events_action" CHECK ("account_ban_events"."action" in ('banned', 'unbanned')),
	CONSTRAINT "account_ban_events_reason" CHECK (("account_ban_events"."action" = 'banned') = ("account_ban_events"."reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "account_ban_events" ADD CONSTRAINT "account_ban_events_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_ban_events" ADD CONSTRAINT "account_ban_events_actor_id_accounts_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_ban_events_account_idx" ON "account_ban_events" USING btree ("account_id","created_at");