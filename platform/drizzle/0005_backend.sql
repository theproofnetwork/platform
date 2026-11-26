-- For a database without challenges: production starts with none. It fails on others, on purpose.
DO $$ BEGIN
  IF EXISTS (SELECT FROM "challenges") THEN
    RAISE EXCEPTION 'this is for a database without challenges';
  END IF;
END $$;--> statement-breakpoint
CREATE SCHEMA "verify";
--> statement-breakpoint
CREATE TYPE "verify"."fetch_status" AS ENUM('queued', 'leased', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "verify"."job_status" AS ENUM('queued', 'leased', 'done', 'stalled', 'cancelled');--> statement-breakpoint
CREATE TYPE "verify"."run_status" AS ENUM('running', 'done', 'stalled');--> statement-breakpoint
CREATE TYPE "verify"."usage_kind" AS ENUM('refill', 'topup', 'charge', 'refund');--> statement-breakpoint
ALTER TYPE "public"."submission_status" ADD VALUE 'snapshotting' BEFORE 'stalled';--> statement-breakpoint
CREATE TABLE "verify"."archives" (
	"key" text PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"bytes" bigint NOT NULL,
	"has" jsonb NOT NULL,
	"used_at" timestamp with time zone NOT NULL,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"complete" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verify"."cloud_spend" (
	"month" text PRIMARY KEY NOT NULL,
	"spent_micro" bigint NOT NULL,
	"fetch_micro" bigint DEFAULT 0 NOT NULL,
	"alarmed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verify"."fetch_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"for_run" boolean NOT NULL,
	"ms" integer NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verify"."fetches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"account_id" uuid,
	"for_run" boolean DEFAULT false NOT NULL,
	"repo_url" text NOT NULL,
	"commit" text NOT NULL,
	"keep_file" text NOT NULL,
	"status" "verify"."fetch_status" DEFAULT 'queued' NOT NULL,
	"wanted" boolean DEFAULT false NOT NULL,
	"retries" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"lease_no" integer DEFAULT 0 NOT NULL,
	"leased_until" timestamp with time zone,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verify"."images" (
	"digest" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"status" "verify"."fetch_status" DEFAULT 'queued' NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"bad" integer DEFAULT 0 NOT NULL,
	"lease_no" integer DEFAULT 0 NOT NULL,
	"leased_until" timestamp with time zone,
	"sha256" text,
	"bytes" bigint,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verify"."jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"run_id" uuid NOT NULL,
	"group" text NOT NULL,
	"account_id" uuid NOT NULL,
	"resources" jsonb NOT NULL,
	"price_per_hour_micro" bigint NOT NULL,
	"status" "verify"."job_status" DEFAULT 'queued' NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"lease_no" integer DEFAULT 0 NOT NULL,
	"node_id" text,
	"paid_until" timestamp with time zone,
	"exhausted" boolean DEFAULT false NOT NULL,
	"charged_free_micro" bigint DEFAULT 0 NOT NULL,
	"charged_paid_micro" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"archive_key" text,
	"archive_from" text,
	"half_bytes" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "jobs_leased_is_paid" CHECK ("verify"."jobs"."status" <> 'leased' or ("verify"."jobs"."paid_until" is not null and "verify"."jobs"."node_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "verify"."nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"token_sha256" text NOT NULL,
	"pool" text DEFAULT 'compute' NOT NULL,
	"cpus" integer NOT NULL,
	"memory_mb" integer NOT NULL,
	"disk_mb" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"instance_id" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"price_per_hour_micro" bigint,
	"accounted_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verify"."outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verify"."results" (
	"key" text PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"reports" jsonb NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verify"."run_fetches" (
	"run_id" uuid NOT NULL,
	"step" text NOT NULL,
	"index" integer NOT NULL,
	"fetch_id" uuid NOT NULL,
	CONSTRAINT "run_fetches_run_id_step_index_pk" PRIMARY KEY("run_id","step","index")
);
--> statement-breakpoint
CREATE TABLE "verify"."runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"entrypoint" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "verify"."run_status" DEFAULT 'running' NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "verify"."stale_objects" (
	"key" text PRIMARY KEY NOT NULL,
	"delete_after" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verify"."steps" (
	"run_id" uuid NOT NULL,
	"name" text NOT NULL,
	"job_id" uuid,
	"report" jsonb,
	CONSTRAINT "steps_run_id_name_pk" PRIMARY KEY("run_id","name")
);
--> statement-breakpoint
CREATE TABLE "verify"."usage_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" "verify"."usage_kind" NOT NULL,
	"free_micro" bigint NOT NULL,
	"paid_micro" bigint NOT NULL,
	"job_id" uuid,
	"ref" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verify"."wallets" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"free_micro" bigint NOT NULL,
	"free_at" timestamp with time zone NOT NULL,
	"paid_micro" bigint DEFAULT 0 NOT NULL,
	"credit_limit_micro" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "wallets_free_not_negative" CHECK ("verify"."wallets"."free_micro" >= 0),
	CONSTRAINT "wallets_credit_not_negative" CHECK ("verify"."wallets"."credit_limit_micro" >= 0),
	CONSTRAINT "wallets_within_credit" CHECK ("verify"."wallets"."paid_micro" >= -"verify"."wallets"."credit_limit_micro")
);
--> statement-breakpoint
DROP INDEX "challenges_locator_key";--> statement-breakpoint
DROP INDEX "submissions_locator_key";--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "repo_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "commit" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ALTER COLUMN "sha256" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" drop column "search_vector";--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "verifier_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "params" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', translate(coalesce(slug, '') || ' ' || params::text, '-._":{}[]', '          ')), 'B') || setweight(to_tsvector('english', coalesce(description, '')), 'C')) STORED;--> statement-breakpoint
CREATE INDEX "challenges_search_idx" ON "challenges" USING gin ("search_vector");--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "params" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "manifest" jsonb;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD CONSTRAINT "jobs_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."outbox" ADD CONSTRAINT "outbox_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."results" ADD CONSTRAINT "results_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."run_fetches" ADD CONSTRAINT "run_fetches_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."run_fetches" ADD CONSTRAINT "run_fetches_fetch_id_fetches_id_fk" FOREIGN KEY ("fetch_id") REFERENCES "verify"."fetches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."steps" ADD CONSTRAINT "steps_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."steps" ADD CONSTRAINT "steps_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "verify"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fetch_usage_account_idx" ON "verify"."fetch_usage" USING btree ("account_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "fetches_what_key" ON "verify"."fetches" USING btree ("repo_url","commit","keep_file");--> statement-breakpoint
CREATE INDEX "fetches_queue_idx" ON "verify"."fetches" USING btree ("status","seq");--> statement-breakpoint
CREATE INDEX "images_queue_idx" ON "verify"."images" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_group_key" ON "verify"."jobs" USING btree ("run_id","group");--> statement-breakpoint
CREATE INDEX "jobs_archive_idx" ON "verify"."jobs" USING btree ("archive_key","status");--> statement-breakpoint
CREATE INDEX "jobs_queue_idx" ON "verify"."jobs" USING btree ("status","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_token_key" ON "verify"."nodes" USING btree ("token_sha256");--> statement-breakpoint
CREATE INDEX "outbox_open_idx" ON "verify"."outbox" USING btree ("id") WHERE processed_at is null;--> statement-breakpoint
CREATE INDEX "run_fetches_fetch_idx" ON "verify"."run_fetches" USING btree ("fetch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_subject_key" ON "verify"."runs" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "steps_job_idx" ON "verify"."steps" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_entries_ref_key" ON "verify"."usage_entries" USING btree ("kind","ref");--> statement-breakpoint
CREATE INDEX "usage_entries_account_idx" ON "verify"."usage_entries" USING btree ("account_id","id");--> statement-breakpoint
ALTER TABLE "challenges" ADD CONSTRAINT "challenges_verifier_id_verifiers_id_fk" FOREIGN KEY ("verifier_id") REFERENCES "public"."verifiers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "challenges_locator_key" ON "challenges" USING btree ("verifier_id",coalesce("repo_url", ''),coalesce("commit", ''),md5("params"::text));--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_locator_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","repo_url","commit",md5("params"::text)) WHERE status <> 'couldnt_finish';--> statement-breakpoint
ALTER TABLE "challenges" DROP COLUMN "module";--> statement-breakpoint
ALTER TABLE "challenges" DROP COLUMN "theorem";--> statement-breakpoint
ALTER TABLE "submissions" DROP COLUMN "module";