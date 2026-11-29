/**
 * The seed's made-up third-party verifier: the only data that shows a verifier without the official tick, its
 * "third-party" mark and a long description (issue #77). Its name and slug have nothing to do with Lean, so it
 * can't be mistaken for the official Lean verifier (#78).
 */
export const THIRD_PARTY_VERIFIER = {
  name: 'Community Checker',
  slug: 'community-checker',
  description:
    'A third-party verifier with its own rules for computer-assisted proofs. Not maintained by the platform.',
  repoUrl: 'https://github.com/community-checkers/checker',
  image: 'ghcr.io/community-checkers/checker',
} as const;
