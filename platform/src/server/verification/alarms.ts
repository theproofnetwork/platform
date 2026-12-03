import { renderMail } from '@/lib/mail-html';
import { sendMail, type Mail } from '../mail';

/** Alarms to the operators (F-005-AC4, F-005-AC5): anything verification can't settle on its own. */
export type AlarmKind =
  | 'retries_exhausted'
  | 'half_of_cap_spent'
  | 'bad_image_copy'
  | 'node_failing'
  | 'queue_stuck'
  | 'outbox_stuck'
  | 'settle_failed'
  /** A market past its due date is held open by a stalled submission (issue #109): retry or give up on it. */
  | 'market_held'
  /** A market paused by an admin for over a day (issue #16). */
  | 'market_paused_long'
  /** Markets past their due date wait for a `couldnt_finish` to be submitted again (issue #85). */
  | 'resubmit_hold'
  /** Half of the month's search inference budget is spent (#26, `server/search-quota.ts`). */
  | 'search_budget_half_spent';

export interface Alarm {
  kind: AlarmKind;
  /** One paragraph per line. */
  message: string;
  submissionId?: string;
  marketId?: string;
}

export interface RaiseOptions {
  /** Reject unless the alarm reached someone, for a caller that tries again later (issue #85). */
  mustDeliver?: boolean;
}

export interface Alarms {
  raise(alarm: Alarm, options?: RaiseOptions): Promise<void>;
}

export class MemoryAlarms implements Alarms {
  readonly raised: Alarm[] = [];

  async raise(alarm: Alarm): Promise<void> {
    this.raised.push(alarm);
  }
}

/**
 * One JSON line on stderr (the host ships container logs to Loki), and a mail
 * to every admin (`server/admins.ts` `adminAddresses`, read for each alarm so a
 * new admin gets them without a deploy). A failing mail never stops verification;
 * with `mustDeliver`, the alarm rejects when no mail went out.
 */
export class OperatorAlarms implements Alarms {
  constructor(
    private readonly recipients: string[] | (() => Promise<string[]>),
    private readonly siteUrl: string,
    private readonly send: (mail: Mail) => Promise<void> = sendMail,
  ) {}

  async raise(alarm: Alarm, options: RaiseOptions = {}): Promise<void> {
    console.error(JSON.stringify({ level: 'alarm', ...alarm }));
    const mail = renderMail({
      siteUrl: this.siteUrl,
      subject: `[qedmarket] verification alarm: ${alarm.kind}`,
      title: `Verification alarm: ${alarm.kind}`,
      blocks: [
        ...alarm.message.split('\n').map((text) => ({ kind: 'p' as const, text })),
        ...(alarm.submissionId ? [{ kind: 'p' as const, text: `Submission ${alarm.submissionId}` }] : []),
        ...(alarm.marketId ? [{ kind: 'p' as const, text: `Market ${alarm.marketId}` }] : []),
      ],
    });
    const recipients =
      typeof this.recipients === 'function'
        ? await this.recipients().catch((error: unknown) => {
            console.error(JSON.stringify({ level: 'error', msg: 'alarm recipients unreadable', error: String(error) }));
            // Nobody was told: a caller that tries again must hear so.
            if (options.mustDeliver) throw error;
            return [];
          })
        : this.recipients;
    const sent = await Promise.all(
      recipients.map((to) =>
        this.send({ to, ...mail }).then(
          () => true,
          (error: unknown) => {
            console.error(JSON.stringify({ level: 'error', msg: 'alarm mail failed', to, error: String(error) }));
            return false;
          },
        ),
      ),
    );
    if (options.mustDeliver && sent.length > 0 && !sent.some(Boolean)) {
      throw new Error(`alarm ${alarm.kind}: no mail went out`);
    }
  }
}
