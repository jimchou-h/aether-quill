import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface AuthorAttemptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
}

export interface AuthorUsageAttempt {
  attemptId: string;
  model: string;
  phase: string;
  status?: 'succeeded' | 'failed';
  usage?: AuthorAttemptUsage;
  chapterNo?: number;
  segmentNo?: number;
  operationType?: string;
}

export interface AuthorUsagePhaseEvent {
  eventId: string;
  phase: string;
  result: 'reused';
  segmentNo?: number;
}

/** Bounded, process-local observations; duplicate attempt IDs never add cost twice. */
export class AuthorOperationUsage {
  private readonly operations = new Map<string, Map<string, AuthorUsageAttempt>>();
  private readonly phaseEvents = new Map<string, Map<string, AuthorUsagePhaseEvent>>();

  private readonly journal: Array<{
    at: string;
    projectId: string;
    operationId: string;
    attempt?: AuthorUsageAttempt;
    event?: AuthorUsagePhaseEvent;
    history?: { input: number; output: number; count: number };
    gap?: boolean;
  }> = [];
  private journalUnavailable = false;
  readonly capturedSince: string;

  constructor(
    private readonly maxOperations = 1000,
    private readonly journalPath?: string
  ) {
    try {
      if (journalPath && existsSync(journalPath)) {
        const lines = readFileSync(journalPath, 'utf8').split('\n').filter(Boolean);
        for (const line of lines) {
          try {
            this.journal.push(JSON.parse(line));
          } catch {
            this.journalUnavailable = true;
          }
        }
      }
    } catch {
      this.journalUnavailable = true;
    }
    if (this.journal.some((row) => row.gap)) this.journalUnavailable = true;
    this.capturedSince = this.journal[0]?.at ?? new Date().toISOString();
    if (!this.journal.length && journalPath && !this.journalUnavailable)
      this.persist({ at: this.capturedSince, projectId: '', operationId: '' });
    for (const row of this.journal) {
      if (row.attempt) this.record(row.projectId, row.operationId, row.attempt, false);
      if (row.event) this.recordEvent(row.projectId, row.operationId, row.event, false);
    }
  }

  private persist(row: (typeof this.journal)[number]): void {
    try {
      if (this.journalPath) {
        mkdirSync(dirname(this.journalPath), { recursive: true });
        if (this.journalUnavailable)
          appendFileSync(
            this.journalPath,
            `${JSON.stringify({ at: row.at, projectId: '', operationId: '', gap: true })}\n`,
            'utf8'
          );
        appendFileSync(this.journalPath, `${JSON.stringify(row)}\n`, 'utf8');
      }
    } catch {
      this.journalUnavailable = true;
    }
    this.journal.push(row);
  }

  recordEvent(
    projectId: string,
    operationId: string,
    event: AuthorUsagePhaseEvent,
    persist = true
  ): void {
    const key = JSON.stringify([projectId, operationId]);
    let events = this.phaseEvents.get(key);
    if (!events) {
      if (this.maxOperations <= 0) return;
      if (this.phaseEvents.size >= this.maxOperations)
        this.phaseEvents.delete(this.phaseEvents.keys().next().value!);
      events = new Map();
    }
    this.phaseEvents.delete(key);
    this.phaseEvents.set(key, events);
    if (!events.has(event.eventId)) {
      if (persist) this.persist({ at: new Date().toISOString(), projectId, operationId, event });
      events.set(event.eventId, { ...event });
    }
  }

  events(projectId: string, operationId: string): AuthorUsagePhaseEvent[] {
    return [...(this.phaseEvents.get(JSON.stringify([projectId, operationId]))?.values() ?? [])];
  }

  record(
    projectId: string,
    operationId: string,
    attempt: AuthorUsageAttempt,
    persist = true
  ): void {
    const key = JSON.stringify([projectId, operationId]);
    let attempts = this.operations.get(key);
    if (!attempts) {
      if (this.maxOperations <= 0) return;
      if (this.operations.size >= this.maxOperations)
        this.operations.delete(this.operations.keys().next().value!);
      attempts = new Map();
      this.operations.set(key, attempts);
    }
    this.operations.delete(key);
    this.operations.set(key, attempts);
    const existing = attempts.get(attempt.attemptId);
    if (existing && (existing.status || !attempt.status)) return;
    if (persist) this.persist({ at: new Date().toISOString(), projectId, operationId, attempt });
    attempts.set(attempt.attemptId, { ...attempt, usage: attempt.usage && { ...attempt.usage } });
  }

  seedHistory(projectId: string, records: Array<{ input: number; output: number }>): void {
    if (
      this.journal.some(
        (row) => row.projectId === projectId && row.operationId === '__history_baseline__'
      )
    )
      return;
    const history = records.reduce<{ input: number; output: number; count: number }>(
      (sum, item) => ({
        input: sum.input + item.input,
        output: sum.output + item.output,
        count: sum.count + 1,
      }),
      { input: 0, output: 0, count: 0 }
    );
    this.persist({
      at: this.capturedSince,
      projectId,
      operationId: '__history_baseline__',
      history,
    });
  }

  projectSnapshot(projectId: string, cutoff = String(this.journal.length), page = 1) {
    if (this.journalUnavailable) throw new Error('usage journal unavailable');
    if (!/^\d+$/.test(cutoff) || Number(cutoff) > this.journal.length)
      throw new Error('invalid snapshot');
    const grouped = new Map<
      string,
      {
        createdAt: string;
        attempts: Map<string, AuthorUsageAttempt>;
        events: Map<string, AuthorUsagePhaseEvent>;
        history?: { input: number; output: number; count: number };
      }
    >();
    for (const row of this.journal.slice(0, Number(cutoff))) {
      if (row.projectId !== projectId) continue;
      let operation = grouped.get(row.operationId);
      if (!operation) {
        operation = { createdAt: row.at, attempts: new Map(), events: new Map() };
        grouped.set(row.operationId, operation);
      }
      if (row.attempt) operation.attempts.set(row.attempt.attemptId, row.attempt);
      if (row.event) operation.events.set(row.event.eventId, row.event);
      if (row.history) operation.history = row.history;
    }
    const operations = [...grouped]
      .filter(([, operation]) => !operation.history || operation.history.count > 0)
      .map(([operationId, operation]) => ({
        operationId,
        createdAt: operation.createdAt,
        attempts: [...operation.attempts.values()],
        events: [...operation.events.values()],
        history: operation.history,
      }))
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.operationId.localeCompare(a.operationId)
      );
    const attempts = operations.flatMap((operation) => operation.attempts);
    const sum = (field: keyof AuthorAttemptUsage) => {
      const values = attempts
        .map((attempt) => attempt.usage?.[field])
        .filter(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value >= 0
        );
      return {
        tokens: values.length ? values.reduce((a, b) => a + b, 0) : undefined,
        covered: values.length,
      };
    };
    const history = operations.find((operation) => operation.history)?.history;
    const input = sum('inputTokens');
    const output = sum('outputTokens');
    if (history?.count) {
      input.tokens = (input.tokens ?? 0) + history.input;
      output.tokens = (output.tokens ?? 0) + history.output;
    }
    const total = { attempts: attempts.length, input, output, cache: sum('cacheTokens') };
    const safePage = Math.max(1, Math.floor(page) || 1);
    return {
      cutoff,
      capturedSince: this.capturedSince,
      total,
      page: safePage,
      pages: Math.ceil(operations.length / 20),
      operations: operations.slice((safePage - 1) * 20, safePage * 20),
    };
  }

  snapshot(projectId: string, operationId: string) {
    const attempts = [
      ...(this.operations.get(JSON.stringify([projectId, operationId]))?.values() ?? []),
    ];
    const sum = (field: keyof AuthorAttemptUsage) => {
      const values = attempts
        .map((attempt) => attempt.usage?.[field])
        .filter(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value >= 0
        );
      return {
        tokens: values.length ? values.reduce((a, b) => a + b, 0) : undefined,
        covered: values.length,
      };
    };
    return {
      attempts: attempts.length,
      failed: attempts.filter((attempt) => attempt.status === 'failed').length,
      input: sum('inputTokens'),
      output: sum('outputTokens'),
      cache: sum('cacheTokens'),
      phases: Object.fromEntries(
        [...new Set(attempts.map((a) => a.phase))].map((phase) => [
          phase,
          attempts.filter((a) => a.phase === phase).length,
        ])
      ),
      models: Object.fromEntries(
        [...new Set(attempts.map((a) => a.model))].map((model) => [
          model,
          attempts.filter((a) => a.model === model).length,
        ])
      ),
    };
  }

  lookup(projectId: string, operationId: string) {
    return this.operations.has(JSON.stringify([projectId, operationId]))
      ? this.snapshot(projectId, operationId)
      : null;
  }
}
