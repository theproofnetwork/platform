ALTER TABLE "accounts" ADD COLUMN "banned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "banned_by" uuid;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "ban_reason" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_banned_by_accounts_id_fk" FOREIGN KEY ("banned_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_ban_has_reason" CHECK (("accounts"."banned_at" is null) = ("accounts"."ban_reason" is null));