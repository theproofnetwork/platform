-- Problems group markets; comments and follows move from a market to its problem.
-- Every existing market's problem is its challenge's: one problem per challenge
-- with markets, with the challenge's id, slug, title and description.
CREATE TABLE "problems" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "problems" ADD CONSTRAINT "problems_created_by_accounts_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "problems_slug_key" ON "problems" USING btree ("slug");--> statement-breakpoint
INSERT INTO "problems" ("id", "slug", "title", "description", "created_by", "created_at")
  SELECT c."id", c."slug", c."title", c."description", c."created_by", c."created_at" FROM "challenges" c
  WHERE EXISTS (SELECT 1 FROM "markets" m WHERE m."challenge_id" = c."id");--> statement-breakpoint

ALTER TABLE "markets" ADD COLUMN "problem_id" uuid;--> statement-breakpoint
UPDATE "markets" SET "problem_id" = "challenge_id";--> statement-breakpoint
ALTER TABLE "markets" ALTER COLUMN "problem_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "kind" text DEFAULT 'solved_by' NOT NULL;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "markets_problem_due_idx" ON "markets" USING btree ("problem_id","due_at");--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_kind" CHECK ("markets"."kind" in ('solved_by'));--> statement-breakpoint

ALTER TABLE "comments" ADD COLUMN "problem_id" uuid;--> statement-breakpoint
UPDATE "comments" c SET "problem_id" = m."problem_id" FROM "markets" m WHERE m."id" = c."market_id";--> statement-breakpoint
ALTER TABLE "comments" ALTER COLUMN "problem_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "comments" DROP CONSTRAINT "comments_market_id_markets_id_fk";--> statement-breakpoint
DROP INDEX "comments_market_created_idx";--> statement-breakpoint
ALTER TABLE "comments" DROP COLUMN "market_id";--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comments_problem_created_idx" ON "comments" USING btree ("problem_id","created_at");--> statement-breakpoint

-- Following two markets of one problem is following it once.
CREATE TABLE "follows_by_problem" AS
  SELECT f."account_id", m."problem_id", min(f."created_at") AS "created_at"
  FROM "follows" f JOIN "markets" m ON m."id" = f."market_id"
  GROUP BY f."account_id", m."problem_id";--> statement-breakpoint
DELETE FROM "follows";--> statement-breakpoint
ALTER TABLE "follows" DROP CONSTRAINT "follows_market_id_markets_id_fk";--> statement-breakpoint
DROP INDEX "follows_market_id_idx";--> statement-breakpoint
ALTER TABLE "follows" DROP CONSTRAINT "follows_account_id_market_id_pk";--> statement-breakpoint
ALTER TABLE "follows" DROP COLUMN "market_id";--> statement-breakpoint
ALTER TABLE "follows" ADD COLUMN "problem_id" uuid NOT NULL;--> statement-breakpoint
INSERT INTO "follows" ("account_id", "problem_id", "created_at")
  SELECT "account_id", "problem_id", "created_at" FROM "follows_by_problem";--> statement-breakpoint
DROP TABLE "follows_by_problem";--> statement-breakpoint
ALTER TABLE "follows" ADD CONSTRAINT "follows_account_id_problem_id_pk" PRIMARY KEY("account_id","problem_id");--> statement-breakpoint
ALTER TABLE "follows" ADD CONSTRAINT "follows_problem_id_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "follows_problem_id_idx" ON "follows" USING btree ("problem_id");
