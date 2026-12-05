DROP INDEX "submissions_locator_key";--> statement-breakpoint
DROP INDEX "submissions_export_key";--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "statement_location" jsonb;--> statement-breakpoint
ALTER TABLE "problems" ADD COLUMN "prize" jsonb;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "method" text;--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_locator_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","repo_url","commit",coalesce("method", ''),md5("params"::text)) WHERE status not in ('couldnt_finish', 'stalled');--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_export_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","sha256",coalesce("method", ''),md5("params"::text)) WHERE export_bytes is not null and status not in ('couldnt_finish', 'stalled');