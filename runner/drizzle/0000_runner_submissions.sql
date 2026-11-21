CREATE TABLE "runner_submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"job" jsonb NOT NULL,
	"submitted_at" bigint NOT NULL,
	"status" text NOT NULL,
	"first_run" jsonb,
	"infra_failures" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"tampered_locator" text,
	"reused_from" text,
	CONSTRAINT "runner_submissions_status" CHECK ("runner_submissions"."status" in ('queued', 'running', 'done', 'tampered', 'stalled')),
	CONSTRAINT "runner_submissions_infra_failures" CHECK ("runner_submissions"."infra_failures" >= 0)
);
--> statement-breakpoint
CREATE INDEX "runner_submissions_queue" ON "runner_submissions" USING btree ("status","submitted_at","id");--> statement-breakpoint
CREATE INDEX "runner_submissions_key" ON "runner_submissions" USING btree ("key");