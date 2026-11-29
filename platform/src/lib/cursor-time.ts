const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/**
 * Whether `text` is a time a keyset cursor may carry: UTC in ISO form, to the
 * microsecond at most, on a real calendar day from year 1 on. A cursor's time
 * goes to Postgres as text (`::timestamptz`), which refuses the 30th of
 * February, month 13 or year 0: a client's cursor holding one would fail the
 * query, a 500. Pure and client-safe.
 */
export function isCursorTime(text: unknown): text is string {
  if (typeof text !== 'string' || !ISO_UTC.test(text) || text.startsWith('0000')) return false;
  // Milliseconds are as precise as a JS Date gets; the date and time must survive the round trip.
  const ms = new Date(text.replace(/(\.\d{3})\d+Z$/, '$1Z'));
  return !Number.isNaN(ms.getTime()) && ms.toISOString().slice(0, 19) === text.slice(0, 19);
}
