/**
 * OpenAI-compatible chat completion SSE 行解析（跨 TCP chunk 缓冲）。
 */

export type ProviderUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cacheTokens?: number;
};
export type ProviderSseLineResult = (
  | { type: 'content'; content: string; finishReason?: string | null }
  | { type: 'reasoning'; finishReason?: string | null }
  | { type: 'done' }
  | { type: 'skip'; finishReason?: string | null }
  | { type: 'malformed'; data: string; error: string }
) & { usage?: ProviderUsage };

export function extractProviderChatText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((part) => extractProviderChatText(part)).join('');
  }
  if (value && typeof value === 'object') {
    const record = value as { text?: unknown; content?: unknown };
    if (typeof record.text === 'string') {
      return record.text;
    }
    if (record.content !== undefined && record.content !== value) {
      return extractProviderChatText(record.content);
    }
  }
  return '';
}

export function splitProviderSseBuffer(buffer: string): {
  completeLines: string[];
  remainder: string;
} {
  const parts = buffer.split('\n');
  const remainder = parts.pop() ?? '';
  return { completeLines: parts, remainder };
}

export function parseProviderSseLine(line: string): ProviderSseLineResult {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':')) {
    return { type: 'skip' };
  }
  if (!trimmed.startsWith('data:')) {
    return { type: 'skip' };
  }

  const data = trimmed.replace(/^data:\s*/, '');
  if (data === '[DONE]') {
    return { type: 'done' };
  }
  if (!data) {
    return { type: 'skip' };
  }

  try {
    const parsed = JSON.parse(data) as {
      usage?: {
        prompt_tokens?: unknown;
        completion_tokens?: unknown;
        total_tokens?: unknown;
        prompt_cache_hit_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown };
      };
      choices?: Array<{
        finish_reason?: string | null;
        delta?: {
          content?: unknown;
          reasoning_content?: unknown;
          reasoning?: unknown;
          thinking?: unknown;
        };
        message?: { content?: unknown };
      }>;
    };
    const usage: ProviderUsage = {};
    const cacheTokens =
      parsed.usage?.prompt_tokens_details?.cached_tokens ?? parsed.usage?.prompt_cache_hit_tokens;
    if (typeof cacheTokens === 'number' && Number.isFinite(cacheTokens))
      usage.cacheTokens = cacheTokens;
    if (
      typeof parsed.usage?.prompt_tokens === 'number' &&
      Number.isFinite(parsed.usage.prompt_tokens)
    )
      usage.promptTokens = parsed.usage.prompt_tokens;
    if (
      typeof parsed.usage?.completion_tokens === 'number' &&
      Number.isFinite(parsed.usage.completion_tokens)
    )
      usage.completionTokens = parsed.usage.completion_tokens;
    if (
      typeof parsed.usage?.total_tokens === 'number' &&
      Number.isFinite(parsed.usage.total_tokens)
    )
      usage.totalTokens = parsed.usage.total_tokens;
    const usageField = Object.keys(usage).length ? { usage } : {};
    const choice = parsed.choices?.[0];
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    const deltaContent = extractProviderChatText(choice?.delta?.content);
    const messageContent = extractProviderChatText(choice?.message?.content);
    const content = deltaContent || messageContent;
    const reasoning = extractProviderChatText(
      choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? choice?.delta?.thinking
    );
    if (content) {
      return { type: 'content', content, finishReason, ...usageField };
    }
    if (reasoning) {
      return { type: 'reasoning', finishReason, ...usageField };
    }
    if (finishReason) {
      return { type: 'skip', finishReason, ...usageField };
    }
    return { type: 'skip', ...usageField };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { type: 'malformed', data, error: message };
  }
}

/**
 * 将新到达的流式字节并入缓冲，返回可消费的完整行解析结果。
 */
export function consumeProviderSseStreamChunk(
  buffer: string,
  chunk: string
): { nextBuffer: string; events: ProviderSseLineResult[] } {
  const combined = buffer + chunk;
  const { completeLines, remainder } = splitProviderSseBuffer(combined);
  const events: ProviderSseLineResult[] = [];

  for (const line of completeLines) {
    events.push(parseProviderSseLine(line));
  }

  return { nextBuffer: remainder, events };
}

export function flushProviderSseStreamBuffer(buffer: string): {
  events: ProviderSseLineResult[];
} {
  const trimmed = buffer.trim();
  if (!trimmed) {
    return { events: [] };
  }
  return { events: [parseProviderSseLine(trimmed)] };
}
