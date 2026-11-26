ALTER TABLE "problems" ADD COLUMN "tags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "problems_tags_idx" ON "problems" USING gin ("tags");