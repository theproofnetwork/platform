DO $$ BEGIN
  IF EXISTS (SELECT FROM "verifiers" WHERE "manifest" IS NULL) THEN
    RAISE EXCEPTION 'a verifier has no manifest: give it one first';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "verification_budget" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "verification_budget" CASCADE;--> statement-breakpoint
DROP INDEX "submissions_locator_key";--> statement-breakpoint
ALTER TABLE "verifiers" ALTER COLUMN "manifest" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "refunded_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "failed_on" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "expired" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "bundle" text;--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_locator_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","repo_url","commit",md5("params"::text)) WHERE status not in ('couldnt_finish', 'stalled');--> statement-breakpoint
ALTER TABLE "submissions" DROP COLUMN "attempts";--> statement-breakpoint
ALTER TABLE "submissions" DROP COLUMN "infra_failures";--> statement-breakpoint
ALTER TABLE "submissions" DROP COLUMN "current_run";--> statement-breakpoint
ALTER TABLE "submissions" DROP COLUMN "first_run";--> statement-breakpoint
ALTER TABLE "verify"."outbox" ADD COLUMN "tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_manifest_object" CHECK (jsonb_typeof("verifiers"."manifest") = 'object');
