CREATE TABLE "trading_days" (
	"account_id" uuid NOT NULL,
	"day" date NOT NULL,
	"order_id" uuid,
	"bonus_micro" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trading_days_account_id_day_pk" PRIMARY KEY("account_id","day"),
	CONSTRAINT "trading_days_bonus_not_negative" CHECK ("trading_days"."bonus_micro" >= 0)
);
--> statement-breakpoint
ALTER TABLE "trading_days" ADD CONSTRAINT "trading_days_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trading_days" ADD CONSTRAINT "trading_days_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- The trading days before #223, from the fills on record at the default minimum (a quarter of a bonus of 50), so that a
-- streak does not start from nothing. No bonus is paid for them.
INSERT INTO "trading_days" ("account_id", "day", "order_id", "bonus_micro", "created_at")
SELECT DISTINCT ON (o."account_id", (o."created_at" AT TIME ZONE 'UTC')::date)
  o."account_id", (o."created_at" AT TIME ZONE 'UTC')::date, o."id", 0, o."created_at"
FROM "orders" o JOIN "accounts" a ON a."id" = o."account_id"
WHERE o."shares_micro" <> 0 AND abs(o."cost_micro") >= 12500000
  AND NOT a."is_house" AND NOT a."is_platform" AND NOT a."is_admin" AND a."deleted_at" IS NULL
ORDER BY o."account_id", (o."created_at" AT TIME ZONE 'UTC')::date, o."created_at", o."id";
