CREATE TABLE "market_mail_deliveries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"problem_id" uuid NOT NULL,
	"kind" text DEFAULT 'resolution' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"budgeted" boolean DEFAULT false NOT NULL,
	"next_try_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "market_mail_deliveries_kind" CHECK ("market_mail_deliveries"."kind" in ('resolution')),
	CONSTRAINT "market_mail_deliveries_status" CHECK ("market_mail_deliveries"."status" in ('pending', 'sent', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "market_mail_items" (
	"market_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"delivery_id" bigint NOT NULL,
	CONSTRAINT "market_mail_items_market_id_account_id_pk" PRIMARY KEY("market_id","account_id")
);
--> statement-breakpoint
CREATE TABLE "market_mails" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"problem_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	"holders" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"by_proof" boolean DEFAULT false NOT NULL,
	"grouped_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "market_mail_deliveries" ADD CONSTRAINT "market_mail_deliveries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mail_deliveries" ADD CONSTRAINT "market_mail_deliveries_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mail_items" ADD CONSTRAINT "market_mail_items_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mail_items" ADD CONSTRAINT "market_mail_items_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mail_items" ADD CONSTRAINT "market_mail_items_delivery_id_market_mail_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."market_mail_deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "market_mail_deliveries_pending_idx" ON "market_mail_deliveries" USING btree ("problem_id","id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "market_mail_deliveries_account_idx" ON "market_mail_deliveries" USING btree ("account_id","problem_id");--> statement-breakpoint
CREATE INDEX "market_mail_items_delivery_idx" ON "market_mail_items" USING btree ("delivery_id");--> statement-breakpoint
CREATE UNIQUE INDEX "market_mails_market_key" ON "market_mails" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "market_mails_waiting_idx" ON "market_mails" USING btree ("problem_id","created_at") WHERE grouped_at is null;