-- Links last 15 minutes; one made before links had a code cannot be approved safely.
DELETE FROM "agent_links";--> statement-breakpoint
ALTER TABLE "agent_links" ADD COLUMN "network" text;--> statement-breakpoint
ALTER TABLE "agent_links" ADD COLUMN "code_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_links" ADD COLUMN "wrong_codes" integer DEFAULT 0 NOT NULL;