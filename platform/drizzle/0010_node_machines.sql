ALTER TABLE "verify"."nodes" ADD COLUMN "instance_id" text;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "price_per_hour_micro" bigint;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "accounted_until" timestamp with time zone;