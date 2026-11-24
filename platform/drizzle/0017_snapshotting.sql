ALTER TYPE "public"."submission_status" ADD VALUE 'snapshotting' BEFORE 'stalled';--> statement-breakpoint
DROP INDEX "submissions_locator_key";--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_locator_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","repo_url","commit",md5("params"::text)) WHERE status <> 'couldnt_finish';--> statement-breakpoint
-- Copies used to be file systems; now they are what the registry has (executor/src/oci.rs).
DELETE FROM "verify"."images";
