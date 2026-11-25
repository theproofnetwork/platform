-- The search vector's rewrite and the backfills run over whole tables: past the pool's 15 s
-- statement limit (`db/index.ts`) at scale. Drizzle runs migrations in one transaction.
SET LOCAL statement_timeout = 0;--> statement-breakpoint
CREATE TABLE "challenge_links" (
	"challenge_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	CONSTRAINT "challenge_links_challenge_id_market_id_pk" PRIMARY KEY("challenge_id","market_id")
);
--> statement-breakpoint
CREATE TABLE "comment_links" (
	"comment_id" uuid NOT NULL,
	"market_id" uuid NOT NULL,
	CONSTRAINT "comment_links_comment_id_market_id_pk" PRIMARY KEY("comment_id","market_id")
);
--> statement-breakpoint
CREATE TABLE "market_participants" (
	"market_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"last_active_at" timestamp with time zone NOT NULL,
	CONSTRAINT "market_participants_market_id_account_id_pk" PRIMARY KEY("market_id","account_id")
);
--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "statement" text;--> statement-breakpoint
-- A generated column's expression can't be changed in place before Postgres 17: drop it (its GIN
-- index goes with it), add the new one after `statement`, which it reads, and index it again.
ALTER TABLE "challenges" drop column "search_vector";--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', translate(coalesce(slug, '') || ' ' || coalesce(theorem, '') || ' ' || coalesce(module, ''), '-._', '   ')), 'B') || setweight(to_tsvector('english', coalesce(description, '') || ' ' || translate(coalesce(statement, ''), '-._', '   ')), 'C')) STORED;--> statement-breakpoint
CREATE INDEX "challenges_search_idx" ON "challenges" USING gin ("search_vector");--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "last_comment_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "challenge_links" ADD CONSTRAINT "challenge_links_challenge_id_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."challenges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "challenge_links" ADD CONSTRAINT "challenge_links_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_links" ADD CONSTRAINT "comment_links_comment_id_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment_links" ADD CONSTRAINT "comment_links_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_participants" ADD CONSTRAINT "market_participants_market_id_markets_id_fk" FOREIGN KEY ("market_id") REFERENCES "public"."markets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "market_participants" ADD CONSTRAINT "market_participants_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "challenge_links_market_id_idx" ON "challenge_links" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "comment_links_market_id_idx" ON "comment_links" USING btree ("market_id");--> statement-breakpoint
CREATE INDEX "market_participants_recent_idx" ON "market_participants" USING btree ("last_active_at","market_id");--> statement-breakpoint
CREATE INDEX "comments_created_idx" ON "comments" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "markets_created_by_idx" ON "markets" USING btree ("created_by");--> statement-breakpoint
-- Who took part in each market so far, as `server/participants.ts` keeps it from now on (its
-- `recordParticipants` is the same statement), and each market's latest comment.
INSERT INTO "market_participants" ("market_id", "account_id", "last_active_at")
SELECT market_id, account_id, max(created_at) FROM (
	SELECT market_id, account_id, created_at FROM "orders"
	UNION ALL
	SELECT market_id, account_id, created_at FROM "comments"
) took_part
GROUP BY market_id, account_id;--> statement-breakpoint
UPDATE "markets" m SET "last_comment_at" = c.latest
FROM (SELECT market_id, max(created_at) AS latest FROM "comments" GROUP BY market_id) c
WHERE c.market_id = m.id;