ALTER TABLE "verifiers" ADD COLUMN "official" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- The verifiers built from the platform's own repository are ours: checked and maintained by the platform (issue #77).
UPDATE "verifiers" SET "official" = true WHERE "repo_url" = 'https://github.com/theproofnetwork/proofexchange.org';
