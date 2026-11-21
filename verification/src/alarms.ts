/** Alarms to the operators (F-005-AC4, F-005-AC5, and anything else that needs a human). */
export type AlarmKind = 'runs_disagree' | 'retries_exhausted' | 'runner_refused';

export interface Alarm {
  kind: AlarmKind;
  message: string;
  submissionId?: string;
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

/** Until the destination is decided (an open question in ai-notes/spec-questions.md). */
export class ConsoleAlarms implements Alarms {
  async raise(alarm: Alarm): Promise<void> {
    console.error(`[ALARM] ${alarm.kind}: ${alarm.message}`, { submissionId: alarm.submissionId });
  }
}
