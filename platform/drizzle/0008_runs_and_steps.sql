CREATE TYPE "verify"."run_status" AS ENUM('running', 'done', 'stalled');--> statement-breakpoint
ALTER TYPE "verify"."job_status" ADD VALUE 'cancelled';--> statement-breakpoint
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
CREATE TABLE "verify"."steps" (
	"run_id" uuid NOT NULL,
	"name" text NOT NULL,
	"job_id" uuid,
	"report" jsonb,
	CONSTRAINT "steps_run_id_name_pk" PRIMARY KEY("run_id","name")
);
--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "run_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "group" text NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "resources" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "cpus" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "memory_mb" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "disk_mb" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."outbox" ADD COLUMN "run_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."steps" ADD CONSTRAINT "steps_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."steps" ADD CONSTRAINT "steps_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "verify"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_subject_key" ON "verify"."runs" USING btree ("subject");--> statement-breakpoint
CREATE INDEX "steps_job_idx" ON "verify"."steps" USING btree ("job_id");--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD CONSTRAINT "jobs_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."outbox" ADD CONSTRAINT "outbox_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_group_key" ON "verify"."jobs" USING btree ("run_id","group");