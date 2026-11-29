CREATE TYPE "public"."terms_acceptance_how" AS ENUM('confirm', 'signin', 'banner', 'api_key', 'agent_link', 'agent_code');--> statement-breakpoint
CREATE TABLE "terms_acceptances" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"version" text NOT NULL,
	"how" "terms_acceptance_how" NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "terms_version" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "terms_accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "terms_acceptances_account_version_key" ON "terms_acceptances" USING btree ("account_id","version");--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_terms_together" CHECK (("accounts"."terms_version" is null) = ("accounts"."terms_accepted_at" is null));--> statement-breakpoint
-- Append-only: an agreement, once recorded, is never changed or removed (issue #103).
CREATE FUNCTION "terms_acceptances_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'terms_acceptances is append-only'; END $$;--> statement-breakpoint
CREATE TRIGGER "terms_acceptances_append_only" BEFORE UPDATE OR DELETE ON "terms_acceptances" FOR EACH ROW EXECUTE FUNCTION "terms_acceptances_append_only"();
