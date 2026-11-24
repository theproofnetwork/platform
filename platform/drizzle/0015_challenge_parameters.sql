DROP INDEX "challenges_locator_key";--> statement-breakpoint
DROP INDEX "submissions_locator_key";--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "repo_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "commit" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "sha256" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" drop column "search_vector";--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "verifier_id" uuid;--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "params" jsonb;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "params" jsonb;--> statement-breakpoint
-- What challenges and submissions were: Lean names, on the verifier of their markets.
UPDATE "challenges" SET "params" = jsonb_build_object('module', "module", 'theorem', "theorem"),
  "verifier_id" = coalesce(
    (SELECT m."verifier_id" FROM "markets" m WHERE m."challenge_id" = "challenges"."id" ORDER BY m."created_at" LIMIT 1),
    (SELECT v."id" FROM "verifiers" v ORDER BY v."created_at" LIMIT 1));--> statement-breakpoint
UPDATE "submissions" SET "params" = jsonb_build_object('module', "module");--> statement-breakpoint
-- One that had markets on several verifiers becomes one challenge for each.
INSERT INTO "challenges" ("slug", "title", "description", "repo_url", "commit", "sha256", "bundle_sha256", "source", "created_by", "created_at", "module", "theorem", "params", "verifier_id")
  SELECT c."slug" || '-' || left(md5(o."verifier_id"::text), 6), c."title", c."description", c."repo_url", c."commit", c."sha256", c."bundle_sha256", c."source", c."created_by", c."created_at", c."module", c."theorem", c."params", o."verifier_id"
  FROM (SELECT DISTINCT "challenge_id", "verifier_id" FROM "markets") o JOIN "challenges" c ON c."id" = o."challenge_id" WHERE c."verifier_id" <> o."verifier_id";--> statement-breakpoint
UPDATE "markets" m SET "challenge_id" = n."id" FROM "challenges" c, "challenges" n
  WHERE c."id" = m."challenge_id" AND c."verifier_id" <> m."verifier_id" AND n."verifier_id" = m."verifier_id" AND n."repo_url" = c."repo_url" AND n."commit" = c."commit" AND n."params" = c."params";--> statement-breakpoint
UPDATE "submissions" s SET "challenge_id" = n."id" FROM "challenges" c, "challenges" n
  WHERE c."id" = s."challenge_id" AND c."verifier_id" <> s."verifier_id" AND n."verifier_id" = s."verifier_id" AND n."repo_url" = c."repo_url" AND n."commit" = c."commit" AND n."params" = c."params";--> statement-breakpoint
DELETE FROM "challenges" WHERE "verifier_id" IS NULL;--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "verifier_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "params" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "submissions" ALTER COLUMN "params" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', translate(coalesce(slug, '') || ' ' || params::text, '-._":{}[]', '          ')), 'B') || setweight(to_tsvector('english', coalesce(description, '')), 'C')) STORED;--> statement-breakpoint
CREATE INDEX "challenges_search_idx" ON "challenges" USING gin ("search_vector");--> statement-breakpoint
ALTER TABLE "challenges" ADD CONSTRAINT "challenges_verifier_id_verifiers_id_fk" FOREIGN KEY ("verifier_id") REFERENCES "public"."verifiers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "challenges_locator_key" ON "challenges" USING btree ("verifier_id",coalesce("repo_url", ''),coalesce("commit", ''),md5("params"::text));--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_locator_key" ON "submissions" USING btree ("challenge_id","verifier_id","repo_url","commit",md5("params"::text)) WHERE status <> 'couldnt_finish';--> statement-breakpoint
ALTER TABLE "challenges" DROP COLUMN "module";--> statement-breakpoint
ALTER TABLE "challenges" DROP COLUMN "theorem";--> statement-breakpoint
ALTER TABLE "submissions" DROP COLUMN "module";
