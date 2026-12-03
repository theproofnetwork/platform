ALTER TABLE "accounts" ALTER COLUMN "show_institution" SET DEFAULT true;--> statement-breakpoint
-- #370: every institution is shown unless its person hides it. The old opt-in value (#239) went unused since #262, so every account starts shown.
UPDATE "accounts" SET "show_institution" = true;
