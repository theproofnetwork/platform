ALTER TABLE "markets" ADD COLUMN "best_bid" double precision;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "best_ask" double precision;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "real_depth" double precision;--> statement-breakpoint
ALTER TABLE "markets" ADD COLUMN "maker_depth" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "reference_price" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "best_bid" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "best_ask" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "real_depth" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "maker_depth" double precision;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_reference_range" CHECK (("orders"."reference_price" is null or "orders"."reference_price" between 0 and 1)
        and ("orders"."best_bid" is null or "orders"."best_bid" between 0 and 1)
        and ("orders"."best_ask" is null or "orders"."best_ask" between 0 and 1)
        and ("orders"."real_depth" is null or "orders"."real_depth" >= 0)
        and ("orders"."maker_depth" is null or "orders"."maker_depth" >= 0));