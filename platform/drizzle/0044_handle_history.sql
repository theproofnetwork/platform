CREATE TABLE "handle_history" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"handle_lower" text NOT NULL,
	"account_id" uuid NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reserved_until" timestamp with time zone NOT NULL,
	CONSTRAINT "handle_history_reserved_after_change" CHECK ("handle_history"."reserved_until" > "handle_history"."changed_at")
);
--> statement-breakpoint
ALTER TABLE "handle_history" ADD CONSTRAINT "handle_history_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "handle_history_handle_idx" ON "handle_history" USING btree ("handle_lower","changed_at");--> statement-breakpoint
CREATE INDEX "handle_history_account_idx" ON "handle_history" USING btree ("account_id","changed_at");--> statement-breakpoint
CREATE INDEX "accounts_handle_lower_idx" ON "accounts" USING btree (lower("handle"));