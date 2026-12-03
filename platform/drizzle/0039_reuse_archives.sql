ALTER TABLE "verifiers" ADD COLUMN "reuses_archives_of" uuid;--> statement-breakpoint
ALTER TABLE "verify"."archives" ADD COLUMN "base" text;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "archive_base" text;--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_reuses_archives_of_verifiers_id_fk" FOREIGN KEY ("reuses_archives_of") REFERENCES "public"."verifiers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_reuses_other" CHECK ("verifiers"."reuses_archives_of" <> "verifiers"."id");