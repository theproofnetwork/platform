CREATE TABLE "export_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "submissions" ALTER COLUMN "repo_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "submissions" ALTER COLUMN "commit" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "export_bytes" bigint;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "export_source" text;--> statement-breakpoint
ALTER TABLE "export_uploads" ADD CONSTRAINT "export_uploads_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "export_uploads_account_created_idx" ON "export_uploads" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_export_key" ON "submissions" USING btree ("challenge_id","verifier_id","account_id","sha256") WHERE export_bytes is not null and status not in ('couldnt_finish', 'stalled');--> statement-breakpoint
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_repository_or_export" CHECK (("submissions"."repo_url" is not null and "submissions"."commit" is not null and "submissions"."export_bytes" is null) or ("submissions"."repo_url" is null and "submissions"."commit" is null and "submissions"."export_bytes" is not null));