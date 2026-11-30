CREATE TABLE "verify"."pools" (
	"pool" text PRIMARY KEY NOT NULL,
	"max_nodes" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pools_pool_known" CHECK ("verify"."pools"."pool" in ('compute', 'fetch')),
	CONSTRAINT "pools_max_nodes_not_negative" CHECK ("verify"."pools"."max_nodes" >= 0)
);
