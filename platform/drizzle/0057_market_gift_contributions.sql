ALTER TABLE "markets" ADD COLUMN "sponsored_collateral_micro" bigint;--> statement-breakpoint
ALTER TABLE "markets" ADD CONSTRAINT "markets_sponsored_collateral" CHECK ("markets"."sponsored_collateral_micro" is null or (
        "markets"."collateral_sponsor_id" is not null and "markets"."sponsored_collateral_micro" > 0
        and "markets"."sponsored_collateral_micro" <= "markets"."collateral_micro"
      ));