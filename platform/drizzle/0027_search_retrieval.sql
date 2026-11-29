CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "search_dirty" (
	"challenge_id" uuid PRIMARY KEY NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_documents" (
	"challenge_id" uuid PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"content_hash" text NOT NULL,
	"document" text NOT NULL,
	"names" text[] DEFAULT '{}'::text[] NOT NULL,
	"terms" jsonb NOT NULL,
	"length" integer NOT NULL,
	"embedding" halfvec(1024),
	"embedding_status" text DEFAULT 'pending' NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease" uuid
);
--> statement-breakpoint
CREATE TABLE "search_terms" (
	"term" text NOT NULL,
	"challenge_id" uuid NOT NULL,
	"frequency" integer NOT NULL,
	CONSTRAINT "search_terms_term_challenge_id_pk" PRIMARY KEY("term","challenge_id")
);
--> statement-breakpoint
ALTER TABLE "search_dirty" ADD CONSTRAINT "search_dirty_challenge_id_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."challenges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_documents" ADD CONSTRAINT "search_documents_challenge_id_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."challenges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_terms" ADD CONSTRAINT "search_terms_challenge_id_search_documents_challenge_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."search_documents"("challenge_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "search_documents_pending_idx" ON "search_documents" USING btree ("next_attempt_at") WHERE embedding_status = 'pending';--> statement-breakpoint
CREATE INDEX "search_terms_challenge_idx" ON "search_terms" USING btree ("challenge_id");
--> statement-breakpoint
-- Queue every source mutation, including a Lean statement fetched after challenge creation.
-- Remove stale derived data in the same transaction, before any search can use it.
CREATE FUNCTION mark_search_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO search_dirty(challenge_id, changed_at) VALUES (NEW.id, now())
    ON CONFLICT(challenge_id) DO UPDATE SET changed_at = excluded.changed_at;
  DELETE FROM search_documents WHERE challenge_id = NEW.id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER challenges_search_insert AFTER INSERT ON challenges
  FOR EACH ROW EXECUTE FUNCTION mark_search_dirty();
--> statement-breakpoint
CREATE TRIGGER challenges_search_update AFTER UPDATE OF slug, title, description, statement, params ON challenges
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug OR OLD.title IS DISTINCT FROM NEW.title OR OLD.description IS DISTINCT FROM NEW.description
    OR OLD.statement IS DISTINCT FROM NEW.statement OR OLD.params IS DISTINCT FROM NEW.params)
  EXECUTE FUNCTION mark_search_dirty();
--> statement-breakpoint
INSERT INTO search_dirty(challenge_id) SELECT id FROM challenges;

--> statement-breakpoint
CREATE INDEX "search_documents_names_idx" ON "search_documents" USING gin ("names");
--> statement-breakpoint
CREATE INDEX "search_documents_version_idx" ON "search_documents" USING btree ("version", "challenge_id", "length");
