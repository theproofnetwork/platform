ALTER TABLE "verify"."outbox" DROP CONSTRAINT "outbox_job_id_jobs_id_fk";
--> statement-breakpoint
DROP INDEX "verify"."jobs_subject_key";--> statement-breakpoint
ALTER TABLE "verify"."jobs" DROP COLUMN "subject";--> statement-breakpoint
ALTER TABLE "verify"."jobs" DROP COLUMN "payload";--> statement-breakpoint
ALTER TABLE "verify"."jobs" DROP COLUMN "result";--> statement-breakpoint
ALTER TABLE "verify"."outbox" DROP COLUMN "job_id";