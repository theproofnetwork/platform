-- An earlier version of 0017 marked verifiers official by their repository URL, which also matches a fork's
-- commits (GitHub serves them under the parent's URL). Where it ran, no verifier stays official on its say-so:
-- an admin marks the Lean verifier with PUT /verifiers/{id}/official (issue #77, the review of #78).
UPDATE "verifiers" SET "official" = false;
