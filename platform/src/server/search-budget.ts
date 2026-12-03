import { clientIp } from './api/http';
import { consume } from './ratelimit';
import { searchAIAvailable } from './embeddings';

/** Who a search counts against: the account, or the IP when signed out (also the daily quotas', `search-quota.ts`). */
export function searchIdentity(req: Request, accountId?: string): string {
  return accountId ? `account:${accountId}` : `ip:${clientIp(req) ?? 'unknown'}`;
}

/** Both the HTML search and API share this budget. Exhaustion keeps keyword search available. */
export async function searchBudget(req: Request, accountId?: string): Promise<boolean> {
  if (!searchAIAvailable()) return false;
  return (await consume(`search-${searchIdentity(req, accountId)}`, { burst: 20, perSecond: 1 })).allowed;
}

/** Share the cost of ranked SQL across every public caller and Worker instance. */
export async function rankedSearchBudget(): Promise<boolean> {
  return (await consume('ranked-search:global', { burst: 4, perSecond: 2 })).allowed;
}
