import { createHash } from 'node:crypto';

export interface PlotContextCacheInput {
  projectId: string;
  chapterNo: number;
  messages: ReadonlyArray<{ role: string; content: string }>;
  model: string;
  temperature: number;
  maxTokens: number;
  provider?: string;
  generationOptions?: Record<string, unknown>;
}
export interface PlotContextCacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
}
const VERSION = 1;
const TTL_SECONDS = 3600;

/** Hash only the effective input, never operation IDs, trace IDs, or timestamps. */
export function plotContextCacheKey(input: PlotContextCacheInput): string {
  const canonical = JSON.stringify({ version: VERSION, ...input }, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
    }
    return value;
  });
  return `aq:plot-context:v${VERSION}:${createHash('sha256').update(canonical).digest('hex')}`;
}

/** Fail-open cache; caller must supply the same full parser used for normal results. */
export class PlotContextCache {
  constructor(private readonly store: PlotContextCacheStore | null) {}

  async read(
    input: PlotContextCacheInput,
    validate: (text: string) => boolean
  ): Promise<string | null> {
    if (!this.store) return null;
    try {
      const raw = await this.store.get(plotContextCacheKey(input));
      if (!raw) return null;
      const value: unknown = JSON.parse(raw);
      if (
        !value ||
        typeof value !== 'object' ||
        !('version' in value) ||
        value.version !== VERSION ||
        !('text' in value) ||
        typeof value.text !== 'string' ||
        !validate(value.text)
      )
        return null;
      return value.text;
    } catch {
      return null;
    }
  }

  async write(
    input: PlotContextCacheInput,
    text: string,
    validate: (text: string) => boolean,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.store || signal?.aborted) return;
    try {
      if (!validate(text) || signal?.aborted) return;
      await this.store.set(
        plotContextCacheKey(input),
        JSON.stringify({ version: VERSION, text }),
        'EX',
        TTL_SECONDS
      );
    } catch {
      /* Cache failure must never fail generation. */
    }
  }
}
