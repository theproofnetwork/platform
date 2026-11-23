CREATE SCHEMA "verify";
--> statement-breakpoint
CREATE TYPE "verify"."job_status" AS ENUM('queued', 'leased', 'done', 'stalled');--> statement-breakpoint
CREATE TYPE "verify"."usage_kind" AS ENUM('refill', 'topup', 'charge', 'refund');--> statement-breakpoint
CREATE TABLE "verify"."cloud_spend" (
	"month" text PRIMARY KEY NOT NULL,
	"spent_micro" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verify"."jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"account_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"payload" jsonb NOT NULL,
	"price_per_hour_micro" bigint NOT NULL,
	"status" "verify"."job_status" DEFAULT 'queued' NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"lease_no" integer DEFAULT 0 NOT NULL,
	"node_id" text,
	"paid_until" timestamp with time zone,
	"exhausted" boolean DEFAULT false NOT NULL,
	"charged_free_micro" bigint DEFAULT 0 NOT NULL,
	"charged_paid_micro" bigint DEFAULT 0 NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "jobs_leased_is_paid" CHECK ("verify"."jobs"."status" <> 'leased' or ("verify"."jobs"."paid_until" is not null and "verify"."jobs"."node_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "verify"."outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"job_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone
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
ALTER TABLE "verify"."outbox" ADD CONSTRAINT "outbox_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "verify"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_subject_key" ON "verify"."jobs" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "jobs_queue_idx" ON "verify"."jobs" USING btree ("status","seq");--> statement-breakpoint
CREATE INDEX "outbox_open_idx" ON "verify"."outbox" USING btree ("id") WHERE processed_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_entries_ref_key" ON "verify"."usage_entries" USING btree ("kind","ref");--> statement-breakpoint
CREATE INDEX "usage_entries_account_idx" ON "verify"."usage_entries" USING btree ("account_id","id");