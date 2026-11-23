CREATE TABLE "verify"."archives" (
	"key" text PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"bytes" bigint NOT NULL,
	"has" jsonb NOT NULL,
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
ALTER TABLE "verify"."jobs" ADD COLUMN "archive_key" text;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "archive_from" text;--> statement-breakpoint
ALTER TABLE "verify"."run_fetches" ADD CONSTRAINT "run_fetches_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify"."run_fetches" ADD CONSTRAINT "run_fetches_fetch_id_fetches_id_fk" FOREIGN KEY ("fetch_id") REFERENCES "verify"."fetches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_fetches_fetch_idx" ON "verify"."run_fetches" USING btree ("fetch_id");--> statement-breakpoint
CREATE INDEX "jobs_archive_idx" ON "verify"."jobs" USING btree ("archive_key","status");