CREATE TYPE "public"."pending_market_status" AS ENUM('checking', 'opened', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "pending_markets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_by" uuid NOT NULL,
	"challenge_id" uuid NOT NULL,
	"verifier_id" uuid NOT NULL,
	"problem_id" uuid,
	"due_at" timestamp with time zone NOT NULL,
	"slug" text,
	"status" "pending_market_status" DEFAULT 'checking' NOT NULL,
	"market_id" uuid,
	"reason" text,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pending_markets" ADD CONSTRAINT "pending_markets_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_markets" ADD CONSTRAINT "pending_markets_challenge_id_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."challenges"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_markets" ADD CONSTRAINT "pending_markets_verifier_id_verifiers_id_fk" FOREIGN KEY ("verifier_id") REFERENCES "public"."verifiers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_markets" ADD CONSTRAINT "pending_markets_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_markets" ADD CONSTRAINT "pending_markets_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_markets_checking_idx" ON "pending_markets" USING btree ("challenge_id","verifier_id") WHERE status = 'checking';--> statement-breakpoint
CREATE INDEX "pending_markets_created_by_idx" ON "pending_markets" USING btree ("created_by","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_markets_one_checking_key" ON "pending_markets" USING btree ("created_by","challenge_id","verifier_id","due_at") WHERE status = 'checking';