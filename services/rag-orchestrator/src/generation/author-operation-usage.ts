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
}

/** Bounded, process-local observations; duplicate attempt IDs never add cost twice. */
export class AuthorOperationUsage {
  private readonly operations = new Map<string, Map<string, AuthorUsageAttempt>>();

  constructor(private readonly maxOperations = 1000) {}

  record(projectId: string, operationId: string, attempt: AuthorUsageAttempt): void {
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
    attempts.set(attempt.attemptId, { ...attempt, usage: attempt.usage && { ...attempt.usage } });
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
