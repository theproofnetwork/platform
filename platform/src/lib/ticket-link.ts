import type { OutcomeLabel } from '@/components/market-types';

/**
 * A small line between the trade ticket and the book beside it (issue #219): the ticket says which outcome it is on
 * and the book follows it; a click on a price in the book tells the ticket to take that price. The two sit in
 * different parts of the page, so this is an event on the window and not props through the whole page. Nothing here
 * is stored or sent anywhere.
 */
const EVENT = 'qm-ticket';

export type TicketMessage =
  | { kind: 'outcome'; marketId: string; outcome: OutcomeLabel }
  | { kind: 'pick'; marketId: string; outcome: OutcomeLabel; side: 'buy' | 'sell'; level: number };

/** The outcome each ticket last said it is on, for a book that mounts after it. */
const last = new Map<string, OutcomeLabel>();

export function ticketOutcome(marketId: string): OutcomeLabel {
  return last.get(marketId) ?? 'yes';
}

export function say(message: TicketMessage): void {
  if (message.kind === 'outcome') last.set(message.marketId, message.outcome);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<TicketMessage>(EVENT, { detail: message }));
}

/** Calls `handler` for every message about this market until the returned function is called. */
export function listen(marketId: string, handler: (message: TicketMessage) => void): () => void {
  const on = (event: Event) => {
    const message = (event as CustomEvent<TicketMessage>).detail;
    if (message.marketId === marketId) handler(message);
  };
  window.addEventListener(EVENT, on);
  return () => window.removeEventListener(EVENT, on);
}
