CREATE TABLE "verification_budget" (
	"month" text PRIMARY KEY NOT NULL,
	"used_cents" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "verification_budget_used_cents" CHECK ("verification_budget"."used_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "verification_submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"job" jsonb NOT NULL,
	"submitted_at" bigint NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"infra_failures" integer DEFAULT 0 NOT NULL,
	"current_run" jsonb,
	"first_run" jsonb,
	"result" jsonb,
	"reused_from" text,
	"stalled_reason" text,
	CONSTRAINT "verification_submissions_status" CHECK ("verification_submissions"."status" in ('queued', 'running', 'done', 'stalled')),
	CONSTRAINT "verification_submissions_counts" CHECK ("verification_submissions"."attempts" >= 0 and "verification_submissions"."infra_failures" >= 0)
);
--> statement-breakpoint
CREATE INDEX "verification_submissions_queue" ON "verification_submissions" USING btree ("status","submitted_at","id");--> statement-breakpoint
CREATE INDEX "verification_submissions_key" ON "verification_submissions" USING btree ("key");