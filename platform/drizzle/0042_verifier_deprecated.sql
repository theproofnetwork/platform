ALTER TABLE "verifiers" ADD COLUMN "deprecated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "deprecated_by" uuid;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "deprecated_reason" text;--> statement-breakpoint
ALTER TABLE "verifiers" ADD COLUMN "successor_id" uuid;--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_deprecated_by_accounts_id_fk" FOREIGN KEY ("deprecated_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_successor_id_verifiers_id_fk" FOREIGN KEY ("successor_id") REFERENCES "public"."verifiers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_deprecation" CHECK ("verifiers"."deprecated_at" is not null or ("verifiers"."deprecated_by" is null and "verifiers"."deprecated_reason" is null and "verifiers"."successor_id" is null));--> statement-breakpoint
ALTER TABLE "verifiers" ADD CONSTRAINT "verifiers_successor_not_self" CHECK ("verifiers"."successor_id" <> "verifiers"."id");