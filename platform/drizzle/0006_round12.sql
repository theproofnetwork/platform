DROP INDEX "submissions_locator_key";--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "refunded_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "failed_on" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "expired" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "bundle" text;--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_locator_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","repo_url","commit",md5("params"::text)) WHERE status not in ('couldnt_finish', 'stalled');