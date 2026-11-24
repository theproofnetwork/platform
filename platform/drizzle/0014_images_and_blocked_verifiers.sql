CREATE TABLE "verify"."images" (
	"digest" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"status" "verify"."fetch_status" DEFAULT 'queued' NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"lease_no" integer DEFAULT 0 NOT NULL,
	"leased_until" timestamp with time zone,
	"sha256" text,
	"bytes" bigint,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
CREATE INDEX "images_queue_idx" ON "verify"."images" USING btree ("status","created_at");