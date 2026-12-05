UPDATE "verifiers"
SET "name" = 'Lean 4'
WHERE "name" = 'Lean 4 + Mathlib'
  AND "repo_url" = 'https://github.com/theproofnetwork/lean-verifier'
  AND "folder" = 'src';
