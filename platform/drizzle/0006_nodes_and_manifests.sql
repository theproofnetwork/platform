CREATE TABLE "verify"."nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"token_sha256" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "manifest" jsonb;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "nodes_token_key" ON "verify"."nodes" USING btree ("token_sha256");