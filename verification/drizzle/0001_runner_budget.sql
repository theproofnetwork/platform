CREATE TABLE "runner_budget" (
	"month" text PRIMARY KEY NOT NULL,
	"used_cents" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "runner_budget_used_cents" CHECK ("runner_budget"."used_cents" >= 0)
);
