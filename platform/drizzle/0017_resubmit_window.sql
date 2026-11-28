ALTER TABLE "submissions" ADD COLUMN "counts_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL;--> statement-breakpoint
-- Every submission so far counts from when it was made (issue #85).
UPDATE "submissions" SET "counts_at" = "created_at";
