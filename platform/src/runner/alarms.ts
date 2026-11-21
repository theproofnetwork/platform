/** Alarms to the operators (F-003-AC6, and anything else that needs a human). */
export type AlarmKind = 'runs_disagree' | 'retries_exhausted' | 'machine_left_over';

export interface Alarm {
  kind: AlarmKind;
  message: string;
  submissionId?: string;
  machineId?: string;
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
    console.error(`[ALARM] ${alarm.kind}: ${alarm.message}`, { submissionId: alarm.submissionId, machineId: alarm.machineId });
  }
}
