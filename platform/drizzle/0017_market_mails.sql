CREATE TYPE "public"."market_mail_kind" AS ENUM('submission', 'resolution');--> statement-breakpoint
CREATE TABLE "market_mails" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" "market_mail_kind" NOT NULL,
	"problem_id" uuid NOT NULL,
	"submission_id" uuid,
	"market_id" uuid,
	"holders" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "market_mails_subject" CHECK (("market_mails"."kind" = 'submission' and "market_mails"."submission_id" is not null) or ("market_mails"."kind" = 'resolution' and "market_mails"."market_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "market_mail_opt_in" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_submission_id_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."submissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_mails" ADD CONSTRAINT "market_mails_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;