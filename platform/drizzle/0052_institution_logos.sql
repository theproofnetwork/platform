CREATE TABLE "institution_logos" (
	"name" text PRIMARY KEY NOT NULL,
	"domain" text,
	"source_url" text,
	"mime" text,
	"bytes" "bytea",
	"etag" text,
	"last_modified" text,
	"fetched_at" timestamp with time zone,
	"not_found_at" timestamp with time zone,
	"not_found_reason" text,
	"blocked" boolean DEFAULT false NOT NULL,
	"blocked_reason" text,
	"blocked_at" timestamp with time zone,
	"blocked_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "institution_logos" ADD CONSTRAINT "institution_logos_blocked_by_accounts_id_fk" FOREIGN KEY ("blocked_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;