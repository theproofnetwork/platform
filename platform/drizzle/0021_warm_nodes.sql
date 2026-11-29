ALTER TABLE "verify"."jobs" ADD COLUMN "images" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "reads" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "held_images" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "held_trees" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verify"."nodes" ADD COLUMN "ended_well" boolean[] DEFAULT '{}' NOT NULL;