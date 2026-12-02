import { renderMail } from '@/lib/mail-html';
import { sendMail } from '../mail';

/** Alarms to the operators (F-005-AC4, F-005-AC5): anything verification can't settle on its own. */
export type AlarmKind =
  | 'retries_exhausted'
  | 'half_of_cap_spent'
  | 'bad_image_copy'
  | 'node_failing'
  | 'queue_stuck'
  | 'outbox_stuck'
  | 'settle_failed'
  /** A market waits: on a stalled submission (#109), or past its due date for a `couldnt_finish` to be submitted again (#85). */
  | 'market_held'
  /** A market paused by an admin for over a day (issue #16). */
  | 'market_paused_long';

export interface Alarm {
  kind: AlarmKind;
  message: string;
  submissionId?: string;
  marketId?: string;
}

export interface Alarms {
  raise(alarm: Alarm): Promise<void>;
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
 * new admin gets them without a deploy). A failing mail never stops verification.
 */
export class OperatorAlarms implements Alarms {
  constructor(
    private readonly recipients: string[] | (() => Promise<string[]>),
    private readonly siteUrl: string,
  ) {}

  async raise(alarm: Alarm): Promise<void> {
    console.error(JSON.stringify({ level: 'alarm', ...alarm }));
    const mail = renderMail({
      siteUrl: this.siteUrl,
      subject: `[qedmarket] verification alarm: ${alarm.kind}`,
      title: `Verification alarm: ${alarm.kind}`,
      blocks: [
        { kind: 'p', text: alarm.message },
        ...(alarm.submissionId ? [{ kind: 'p' as const, text: `Submission ${alarm.submissionId}` }] : []),
        ...(alarm.marketId ? [{ kind: 'p' as const, text: `Market ${alarm.marketId}` }] : []),
      ],
    });
    const recipients =
      typeof this.recipients === 'function'
        ? await this.recipients().catch((error: unknown) => {
            console.error(JSON.stringify({ level: 'error', msg: 'alarm recipients unreadable', error: String(error) }));
            return [];
          })
        : this.recipients;
    for (const to of recipients) {
      await sendMail({ to, ...mail }).catch((error: unknown) => {
        console.error(JSON.stringify({ level: 'error', msg: 'alarm mail failed', to, error: String(error) }));
      });
    }
  }
}
