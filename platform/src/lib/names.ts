/**
 * Unicode's bidirectional controls (ALM, LRM, RLM, LRE to RLO, LRI to PDI): they
 * reorder the text around them, so a name holding one can show as something it
 * isn't, as `kurt` did as "truk@ admin" in the review of #24.
 */
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

/** A display name as stored: without bidirectional controls, trimmed. Pure and client-safe. */
export function cleanDisplayName(name: string): string {
  return name.replace(BIDI_CONTROLS, '').trim();
}
