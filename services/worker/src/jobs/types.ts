export interface IngestionJobData {
  type: 'ingestion';
  targetType: 'document';
  targetId: string;
  projectId: string;
  mode: 'full' | 'incremental';
  version: number;
  attemptId: string;
}

export function parseIngestionJob(payload: unknown): IngestionJobData | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const {
    type,
    targetType,
    targetId,
    projectId,
    mode = 'full',
    version,
    attemptId,
  } = payload as Record<string, unknown>;
  if (
    type !== 'ingestion' ||
    targetType !== 'document' ||
    typeof targetId !== 'string' ||
    !targetId.trim() ||
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    (mode !== 'full' && mode !== 'incremental') ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof attemptId !== 'string' ||
    !attemptId.trim()
  ) {
    return undefined;
  }
  return {
    type,
    targetType,
    targetId: targetId.trim(),
    projectId: projectId.trim(),
    mode,
    version,
    attemptId: attemptId.trim(),
  };
}

export interface JobRecord {
  id: string;
  type: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  progress: number;
  data: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
}
