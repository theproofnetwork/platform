/** Where an output that stays is stored. Named by its content, so a later upload can't replace it. */
export function evidenceKey(runId: string, ref: string, sha256: string): string {
  return `evidence/runs/${runId}/${ref}.${sha256}`;
}
