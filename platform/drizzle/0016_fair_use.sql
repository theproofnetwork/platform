ALTER TABLE "verify"."outbox" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."cloud_spend" ADD COLUMN "fetch_micro" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."cloud_spend" ADD COLUMN "alarmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."fetches" ADD COLUMN "busy_ms" integer DEFAULT 0 NOT NULL;