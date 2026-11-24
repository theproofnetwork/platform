CREATE TABLE "verify"."results" (
	"key" text PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"reports" jsonb NOT NULL,
	"made_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "verify"."archives" ADD COLUMN "made_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."archives" ADD COLUMN "complete" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."results" ADD CONSTRAINT "results_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "verify"."runs"("id") ON DELETE no action ON UPDATE no action;