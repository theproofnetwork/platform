CREATE TYPE "verify"."fetch_status" AS ENUM('queued', 'leased', 'done', 'failed');--> statement-breakpoint
CREATE TABLE "verify"."fetches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"account_id" uuid,
	"repo_url" text NOT NULL,
	"commit" text NOT NULL,
	"keep_file" text NOT NULL,
	"status" "verify"."fetch_status" DEFAULT 'queued' NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"lease_no" integer DEFAULT 0 NOT NULL,
	"leased_until" timestamp with time zone,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "pool" text DEFAULT 'compute' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "fetches_what_key" ON "verify"."fetches" USING btree ("repo_url","commit","keep_file");--> statement-breakpoint
CREATE INDEX "fetches_queue_idx" ON "verify"."fetches" USING btree ("status","seq");