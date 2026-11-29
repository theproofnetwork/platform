CREATE TABLE "market_mail_deliveries" (
	"mail_id" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text DEFAULT 'resolution' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"claimed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "market_mail_deliveries_mail_id_account_id_pk" PRIMARY KEY("mail_id","account_id"),
	CONSTRAINT "market_mail_deliveries_kind" CHECK ("market_mail_deliveries"."kind" in ('resolution')),
	CONSTRAINT "market_mail_deliveries_status" CHECK ("market_mail_deliveries"."status" in ('pending', 'sent', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "market_mails" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"problem_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	"holders" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"mail_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "market_mail_opt_in" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "market_mail_deliveries" ADD CONSTRAINT "market_mail_deliveries_mail_id_market_mails_id_fk" FOREIGN KEY ("mail_id") REFERENCES "public"."market_mails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mail_deliveries" ADD CONSTRAINT "market_mail_deliveries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "market_mail_deliveries_pending_idx" ON "market_mail_deliveries" USING btree ("mail_id","account_id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "market_mail_deliveries_account_idx" ON "market_mail_deliveries" USING btree ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "market_mails_market_key" ON "market_mails" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "market_mails_waiting_idx" ON "market_mails" USING btree ("id") WHERE mail_id is null;--> statement-breakpoint
CREATE INDEX "market_mails_mail_idx" ON "market_mails" USING btree ("mail_id");