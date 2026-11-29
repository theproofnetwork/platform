ALTER TABLE "accounts" ADD COLUMN "is_platform" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "challenges" ADD COLUMN "source_lines" integer;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "official" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "versions" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_one_platform_key" ON "accounts" USING btree ("is_platform") WHERE is_platform;--> statement-breakpoint
CREATE INDEX "orders_created_idx" ON "orders" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_versions_object" CHECK (jsonb_typeof("verifiers"."versions") = 'object');