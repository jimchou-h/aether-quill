import {
  buildSummaryLineFromSnapshot,
  normalizePersonaSnapshot,
  tryParsePersonaSnapshotFromText,
  type PersonaSnapshot,
} from './persona-snapshot.util';

const STATUS_LABEL_RE = /^(?:最新)?(?:人物)?状态\s*[：:]\s*/u;
const FENCED_JSON_RE = /```(?:json)?\s*([\s\S]*?)```/i;

export function normalizePersonaStateOutput(raw: string) {
  const withoutLabel = raw.trim().replace(STATUS_LABEL_RE, '').trim();
  const fenced = withoutLabel.match(FENCED_JSON_RE);
  const body = fenced
    ? fenced[1]
    : /^```/.test(withoutLabel)
      ? withoutLabel.replace(/^```(?:json)?[ \t]*\r?\n?/i, '').replace(/```\s*$/u, '')
      : withoutLabel;
  const normalized = body.trim();

  return normalized || null;
}

export interface ChapterPersonaStateItem {
  name: string;
  appeared: boolean;
  /** 兼容旧格式单行状态 */
  state?: string;
  snapshot?: PersonaSnapshot;
  summaryLine?: string;
}

function parseCompleteSnapshot(normalized: string, strict = false): PersonaSnapshot | null {
  if (!normalized.startsWith('{')) {
    return null;
  }
  try {
    const raw = JSON.parse(normalized);
    if (strict) {
      const snapshot = normalizeExtractedPersonaSnapshot(raw);
      return Object.keys(snapshot).length ? snapshot : null;
    }
    const normalizedSnapshot = normalizePersonaSnapshot(raw);
    const snapshot: PersonaSnapshot = {};
    for (const [key, value] of Object.entries(normalizedSnapshot)) {
      if (typeof value === 'string' && value) {
        snapshot[key as keyof PersonaSnapshot] = value;
      }
    }
    return Object.keys(snapshot).length > 0 ? snapshot : null;
  } catch {
    return null;
  }
}

export function normalizeExtractedPersonaSnapshot(raw: unknown): PersonaSnapshot {
  const snapshot = normalizePersonaSnapshot(raw);
  for (const key of Object.keys(snapshot) as Array<keyof PersonaSnapshot>) {
    const value = snapshot[key];
    if (
      !value ||
      /^(?:暂无|未知|无|待更新|未提供|不详)[。！!\s]*$/u.test(value) ||
      /^(?:抱歉|无法(?:从|提取|判断)|没有足够信息|信息不足)/u.test(value)
    ) {
      delete snapshot[key];
    }
  }
  return snapshot;
}

export interface ParsedPersonaStateOutput {
  snapshot: PersonaSnapshot;
  summaryLine: string;
}

export function parsePersonaStateModelOutput(raw: string): ParsedPersonaStateOutput | null {
  const normalized = normalizePersonaStateOutput(raw);
  if (!normalized || normalized === '待更新') {
    return null;
  }

  if (normalized.startsWith('{')) {
    const snapshot = parseCompleteSnapshot(normalized);
    if (!snapshot) {
      return null;
    }
    const summaryLine = buildSummaryLineFromSnapshot(snapshot);
    return summaryLine ? { snapshot, summaryLine } : null;
  }

  return { snapshot: { status: normalized }, summaryLine: normalized };
}

/** 自动提取只接受完整的结构化快照，历史状态展示仍使用宽松解析。 */
export function parseExtractedPersonaState(raw: string): ParsedPersonaStateOutput | null {
  const normalized = normalizePersonaStateOutput(raw);
  if (!normalized) return null;
  const snapshot = parseCompleteSnapshot(normalized, true);
  if (!snapshot) return null;
  const summaryLine = buildSummaryLineFromSnapshot(snapshot);
  return summaryLine ? { snapshot, summaryLine } : null;
}

export function resolvePersonaStateText(raw: string): string {
  return parsePersonaStateModelOutput(raw)?.summaryLine ?? '';
}

export function parseChapterPersonaStatesFromModelContent(raw: unknown): ChapterPersonaStateItem[] {
  let payload = raw;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonText = fenced ? fenced[1].trim() : trimmed;
    try {
      payload = JSON.parse(jsonText);
    } catch {
      return [];
    }
  }

  const items = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as { personas?: unknown[] }).personas)
      ? (payload as { personas: unknown[] }).personas
      : [];

  const parsed: ChapterPersonaStateItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const appeared = record.appeared === true;
    let snapshot = normalizePersonaSnapshot(record.snapshot);
    const legacyState = typeof record.state === 'string' ? record.state.trim() : '';
    if (Object.keys(snapshot).length === 0 && legacyState) {
      snapshot = tryParsePersonaSnapshotFromText(legacyState) ?? snapshot;
    }
    const summaryLineRaw = typeof record.summaryLine === 'string' ? record.summaryLine.trim() : '';
    const summaryLine =
      summaryLineRaw ||
      buildSummaryLineFromSnapshot(snapshot) ||
      resolvePersonaStateText(legacyState) ||
      legacyState;
    if (!name || !summaryLine) {
      continue;
    }
    parsed.push({
      name,
      appeared,
      state: summaryLine,
      summaryLine,
      ...(Object.keys(snapshot).length > 0 ? { snapshot } : {}),
    });
  }

  return parsed;
}
