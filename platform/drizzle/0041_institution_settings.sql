CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
ALTER TABLE "accounts" ALTER COLUMN "show_institution" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_updated_by_accounts_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- #370: every existing account shows its institution. What they had set was off by default and nothing read it
-- since #343, so it says nothing about what anyone chose.
UPDATE "accounts" SET "show_institution" = true WHERE "show_institution" = false;