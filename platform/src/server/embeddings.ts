import { SEARCH_VERSION } from '@/lib/search-ranking';

export const EMBEDDING_MODEL = '@cf/qwen/qwen3-embedding-0.6b';
export const EMBEDDING_DIMENSIONS = 1024;
// Bump when the model, instruction or document format changes; old vectors must not mix.
export const EMBEDDING_VERSION = SEARCH_VERSION;
export interface SearchAI {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}
let binding: SearchAI | null = null;
export function setSearchAI(ai: SearchAI | null) {
  if (binding !== ai) {
    cache.clear();
    unavailableUntil = 0;
  }
  binding = ai;
}
export function searchAIAvailable() {
  return binding !== null;
}

export function checkedVector(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== EMBEDDING_DIMENSIONS ||
    !value.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
    !value.some((v) => v !== 0)
  )
    throw new Error('Invalid search embedding');
  const norm = Math.hypot(...value);
  if (!Number.isFinite(norm)) throw new Error('Invalid search embedding');
  return value.map((v) => v / norm);
}
export async function runSearchAI(model: string, input: Record<string, unknown>): Promise<unknown> {
  if (!binding) throw new Error('Search AI unavailable');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      binding.run(model, input),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Search AI timeout')), 4000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export async function embed(text: string, query = false): Promise<number[]> {
  if (text.length > 14000) throw new Error('Search document exceeds embedding budget');
  const output = await runSearchAI(
    EMBEDDING_MODEL,
    query
      ? { queries: [text], instruction: 'Retrieve the mathematical statement described by this query.' }
      : { documents: [text] },
  );
  return checkedVector((output as { data?: unknown[] })?.data?.[0]);
}
const cache = new Map<string, { until: number; value: number[] }>();
let unavailableUntil = 0;
/** Bounded isolate cache of completed vectors (no cross-request I/O). Failures trip a brief circuit breaker. */
export async function queryEmbedding(text: string): Promise<number[] | null> {
  if (!binding || Date.now() < unavailableUntil) return null;
  const existing = cache.get(text);
  if (existing && existing.until > Date.now()) return existing.value;
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  try {
    const value = await embed(text, true);
    cache.set(text, { until: Date.now() + 60_000, value });
    return value;
  } catch {
    unavailableUntil = Date.now() + 10_000;
    return null;
  }
}
