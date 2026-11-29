import { clientIp } from './api/http';
import { consume } from './ratelimit';
import { searchAIAvailable } from './embeddings';

/** Both the HTML search and API share this budget. Exhaustion keeps keyword search available. */
export async function searchBudget(req: Request, accountId?: string): Promise<boolean> {
  if (!searchAIAvailable()) return false;
  const key = accountId ? `search-account:${accountId}` : `search-ip:${clientIp(req) ?? 'unknown'}`;
  return (await consume(key, { burst: 20, perSecond: 1 })).allowed;
}

/** Share the cost of ranked SQL across every public caller and Worker instance. */
export async function rankedSearchBudget(): Promise<boolean> {
  return (await consume('ranked-search:global', { burst: 4, perSecond: 2 })).allowed;
}
