ALTER TABLE "challenges" ADD COLUMN "bundle_sha256" text;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "bundle_sha256" text;