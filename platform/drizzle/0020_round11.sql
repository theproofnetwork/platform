CREATE TABLE "verify"."fetch_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"for_run" boolean NOT NULL,
	"ms" integer NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "verify"."fetches" ADD COLUMN "wanted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."images" ADD COLUMN "bad" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "verify"."jobs" ADD COLUMN "half_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "fetch_usage_account_idx" ON "verify"."fetch_usage" USING btree ("account_id","at");--> statement-breakpoint
ALTER TABLE "verify"."fetches" DROP COLUMN "busy_ms";