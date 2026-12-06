/**
 * Product events for Umami (`window.umami.track`), in the same website as the
 * page views (`components/Analytics.tsx`): where people leave sign-up,
 * sign-in and the first trade, and what they engage with after. Ported from
 * acceptodds.
 *
 * Event data is **not personal, by construction**: only the fields listed in
 * `EventData` below, each a short code, a flag or a small count. Never an
 * email, handle, name, id, slug, comment text or amount. The page URL is
 * filtered in `lib/analytics.ts` for the same reason, and these must not be
 * a way around it. Add a field here only if it is as harmless as the ones
 * already there.
 *
 * Does nothing server-side, before the tracker has loaded (it retries for a
 * few seconds, since the script is added after hydration), or when analytics
 * is off. It never throws into the page.
 */

export type EventName =
  // sign-up: the address sent or refused
  | 'signup_submitted'
  | 'signup_refused'
  // sign-in
  | 'signin_succeeded'
  | 'signin_failed'
  | 'signin_link_requested'
  | 'signin_link_refused'
  | 'password_reset_requested'
  // the mailed code
  | 'code_confirmed'
  | 'code_failed'
  | 'code_resent'
  // /verify-email once confirmed: each step done, or left
  | 'finish_step'
  | 'finish_left'
  // trading
  | 'market_picked'
  // a problem page's tab: history, prediction or (pro layout, #211) trades (issue #77), discussion, activity (#171) or holders (#217)
  | 'problem_tab'
  // a discussion searched (issue #77)
  | 'comments_searched'
  // a discussion's sub-thread folded by its line (issue #77)
  | 'thread_folded'
  | 'order_placed'
  | 'order_refused'
  | 'sell_opened'
  | 'sell_sized'
  // a problem
  | 'follow_toggled'
  | 'share_opened'
  | 'share_sent'
  | 'share_copied'
  | 'lean_opened'
  | 'chart_axis_toggled'
  // the discussion
  | 'comment_posted'
  | 'comment_refused'
  | 'comment_previewed'
  | 'reply_opened'
  | 'reaction_toggled'
  // a vote on a comment (#365): target 'up' | 'down' | 'off'
  | 'comment_voted'
  | 'comment_link_copied'
  | 'comments_sorted'
  | 'comments_agents_toggled'
  // proofs (issue #68): sent, accepted (`on`: an earlier submission of the same commit came back) or refused
  | 'proof_submitted'
  | 'proof_refused'
  // opening a market (issue #72): opened at once or pending a check (`pending`), or refused
  | 'market_created'
  | 'market_refused'
  | 'pending_market_cancelled'
  // the getting-started tutorial: opened, each step first reached (step 1 included), a step back, and how it
  // ended: finished ('explore' | 'agent') or closed before that, at which step and after how long
  | 'tutorial_opened'
  | 'tutorial_step'
  | 'tutorial_back'
  | 'tutorial_finished'
  | 'tutorial_closed'
  // onboarding an agent: the prompt copied, and from where (`target`: 'tour' | 'agent_link' | 'account' | 'problem')
  | 'agent_prompt_copied';

export interface EventData {
  /** A refusal or failure: the error code, never its message. */
  reason?: string;
  /** What a proof was submitted as (issue #33). */
  kind?: 'repository' | 'export';
  side?: 'buy' | 'sell';
  /** The outcome traded. */
  outcome?: 'yes' | 'no';
  following?: boolean;
  /** A market asked for is pending its statement's check (issue #72). */
  pending?: boolean;
  signedIn?: boolean;
  /** A toggle's new state. */
  on?: boolean;
  /** A problem page's chart tab (issue #77; trades in the pro layout, #211), or discussion or activity (#171). */
  tab?: 'history' | 'prediction' | 'trades' | 'discussion' | 'activity' | 'holders' | 'mentioned';
  /**
   * Where a share went: 'x' | 'linkedin' | 'bluesky' | 'whatsapp' | 'system' (the phone's share sheet, 'system_image' with
   * the picture) | 'link' | 'image' | 'image_file' | 'embed' (#383); how much a sell was:
   * '10' | '50' | '100' | 'custom'; a sort: 'top' | 'new' | …; a reaction's emoji; a finish step:
   * 'name' | 'password'; how the tutorial ended: 'explore' | 'agent'; a tutorial step's name
   * ('markets' | 'proof' | 'create' | 'agent' | 'prompt'); where an agent prompt was copied; where a comment went: 'comment' | 'reply'.
   */
  target?: string;
  /** A tutorial step, counted from 1. */
  step?: number;
  /** Which tutorial (`TOUR_VARIANT`), for comparing versions or A/B arms. */
  variant?: string;
  /** Whole seconds spent, capped at an hour (`elapsedSeconds`). */
  seconds?: number;
}

type Umami = { track: (name: string, data?: Record<string, unknown>) => void };

const ATTEMPTS = 20;
const RETRY_MS = 500;

export function track(name: EventName, data?: EventData, attempt = 0): void {
  if (typeof window === 'undefined') return;
  try {
    const umami = (window as unknown as { umami?: Umami }).umami;
    if (umami) return umami.track(name, data as Record<string, unknown> | undefined);
    // Analytics off or not loaded yet; give the script a few seconds.
    if (attempt < ATTEMPTS) setTimeout(() => track(name, data, attempt + 1), RETRY_MS);
  } catch {
    // Analytics never raises into the page.
  }
}
