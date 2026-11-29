ALTER TABLE "challenges" ADD COLUMN "sources_sha256" text;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "sources_sha256" text;