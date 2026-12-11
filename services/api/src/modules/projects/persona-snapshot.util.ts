export interface PersonaSnapshot {
  /** 着装，如「深灰三件套西装、白衬衫」 */
  clothing?: string;
  /** 相对稳定的外貌特征（发型、体型等） */
  appearance?: string;
  /** 瞬时状态：情绪、伤势、醉酒、疲劳等 */
  status?: string;
  /** 当前/末次位置 */
  location?: string;
  /** 关键持有物 */
  possessions?: string;
}

export interface PersonaChapterStateRecord {
  chapterNo: number;
  appeared: boolean;
  snapshot: PersonaSnapshot;
  summaryLine: string;
  sourceContentHash?: string;
  updatedAt: string;
}

export function isPersonaSnapshotCurrent(
  record: PersonaChapterStateRecord,
  contentHash: string | undefined
): boolean {
  return !record.sourceContentHash || record.sourceContentHash === contentHash;
}

function clampField(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export function normalizePersonaSnapshot(raw: unknown): PersonaSnapshot {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  const record = raw as Record<string, unknown>;
  return {
    clothing: clampField(typeof record.clothing === 'string' ? record.clothing : undefined),
    appearance: clampField(typeof record.appearance === 'string' ? record.appearance : undefined),
    status: clampField(typeof record.status === 'string' ? record.status : undefined),
    location: clampField(typeof record.location === 'string' ? record.location : undefined),
    possessions: clampField(
      typeof record.possessions === 'string' ? record.possessions : undefined
    ),
  };
}

const SNAPSHOT_JSON_FIELD_RE =
  /"(clothing|appearance|status|location|possessions)"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/gu;

function unescapeJsonString(value: string): string {
  return value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function extractSnapshotFieldsFromBrokenJson(text: string): PersonaSnapshot {
  const snapshot: PersonaSnapshot = {};
  for (const match of text.matchAll(SNAPSHOT_JSON_FIELD_RE)) {
    const field = match[1] as keyof PersonaSnapshot;
    const rawValue = unescapeJsonString(match[2] ?? '');
    const normalized = clampField(rawValue);
    if (normalized) {
      snapshot[field] = normalized;
    }
  }
  return snapshot;
}

export function tryParsePersonaSnapshotFromText(text: string | undefined): PersonaSnapshot | null {
  const trimmed = text?.trim();
  if (!trimmed || trimmed === '待更新' || !trimmed.startsWith('{')) {
    return null;
  }

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = (fenced ? fenced[1] : trimmed).trim();

  try {
    const parsed = normalizePersonaSnapshot(JSON.parse(jsonText));
    return Object.keys(parsed).length > 0 ? parsed : null;
  } catch {
    const partial = normalizePersonaSnapshot(extractSnapshotFieldsFromBrokenJson(jsonText));
    return Object.keys(partial).length > 0 ? partial : null;
  }
}

export function snapshotFromLegacyState(state: string | undefined): PersonaSnapshot {
  const trimmed = state?.trim();
  if (!trimmed || trimmed === '待更新') {
    return {};
  }
  const parsed = tryParsePersonaSnapshotFromText(trimmed);
  if (parsed) {
    return parsed;
  }
  return { status: clampField(trimmed) };
}

export function formatPersonaStateDisplay(state: string | undefined): string {
  const trimmed = state?.trim();
  if (!trimmed || trimmed === '待更新') {
    return '待更新';
  }
  const summaryLine = buildSummaryLineFromSnapshot(snapshotFromLegacyState(trimmed));
  if (summaryLine) {
    return summaryLine;
  }
  return trimmed;
}

export function buildSummaryLineFromSnapshot(snapshot: PersonaSnapshot): string {
  const parts: string[] = [];
  if (snapshot.clothing) {
    parts.push(`着装：${snapshot.clothing}`);
  }
  if (snapshot.appearance) {
    parts.push(`外貌：${snapshot.appearance}`);
  }
  if (snapshot.status) {
    parts.push(`状态：${snapshot.status}`);
  }
  if (snapshot.location) {
    parts.push(`位置：${snapshot.location}`);
  }
  if (snapshot.possessions) {
    parts.push(`持有：${snapshot.possessions}`);
  }
  const line = parts.join('；');
  return line;
}

export function resolvePersonaSnapshotAsOfChapter(
  chapterStates: PersonaChapterStateRecord[] | undefined,
  asOfBeforeChapterNo: number
): PersonaChapterStateRecord | null {
  if (!chapterStates?.length || !Number.isFinite(asOfBeforeChapterNo) || asOfBeforeChapterNo <= 1) {
    return null;
  }
  let best: PersonaChapterStateRecord | null = null;
  for (const record of chapterStates) {
    if (record.chapterNo < asOfBeforeChapterNo && (!best || record.chapterNo > best.chapterNo)) {
      best = record;
    }
  }
  return best;
}

export function renumberChapterStatesAfterDelete(
  chapterStates: PersonaChapterStateRecord[] | undefined,
  deletedChapterNo: number
): PersonaChapterStateRecord[] | undefined {
  if (!chapterStates?.length) {
    return chapterStates;
  }
  const next = chapterStates
    .filter((record) => record.chapterNo !== deletedChapterNo)
    .map((record) =>
      record.chapterNo > deletedChapterNo ? { ...record, chapterNo: record.chapterNo - 1 } : record
    )
    .sort((a, b) => a.chapterNo - b.chapterNo);
  return next.length > 0 ? next : undefined;
}

export function renumberChapterStatesByMap(
  chapterStates: PersonaChapterStateRecord[] | undefined,
  oldToNew: Map<number, number>
): PersonaChapterStateRecord[] | undefined {
  if (!chapterStates?.length || oldToNew.size === 0) {
    return chapterStates;
  }
  return chapterStates
    .map((record) => ({
      ...record,
      chapterNo: oldToNew.get(record.chapterNo) ?? record.chapterNo,
    }))
    .sort((a, b) => a.chapterNo - b.chapterNo);
}

export function upsertPersonaChapterState(
  chapterStates: PersonaChapterStateRecord[] | undefined,
  input: {
    chapterNo: number;
    appeared: boolean;
    snapshot: PersonaSnapshot;
    summaryLine: string;
    sourceContentHash?: string;
    updatedAt?: string;
  }
): PersonaChapterStateRecord[] {
  const nextRecord: PersonaChapterStateRecord = {
    chapterNo: input.chapterNo,
    appeared: input.appeared,
    snapshot: normalizePersonaSnapshot(input.snapshot),
    summaryLine: input.summaryLine.trim() || buildSummaryLineFromSnapshot(input.snapshot),
    ...(input.sourceContentHash ? { sourceContentHash: input.sourceContentHash } : {}),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  };
  const list = [...(chapterStates ?? [])];
  const index = list.findIndex((item) => item.chapterNo === input.chapterNo);
  if (index >= 0) {
    list[index] = nextRecord;
  } else {
    list.push(nextRecord);
    list.sort((a, b) => a.chapterNo - b.chapterNo);
  }
  return list;
}

export function formatPersonaSnapshotPromptLine(
  name: string,
  record: PersonaChapterStateRecord | null,
  fallbackState?: string
): string {
  const ending =
    buildSummaryLineFromSnapshot(record?.snapshot ?? {}) || record?.summaryLine?.trim();
  if (record && ending) {
    const prefix = record.appeared ? '' : '本章未出场，沿用：';
    return `${name}：${prefix}${ending}（截至第${record.chapterNo}章）`;
  }
  const fallback = fallbackState?.trim();
  if (fallback && fallback !== '待更新') {
    return `${name}：${fallback}（手工状态，截至最新）`;
  }
  return `${name}：暂无快照`;
}

export function buildPersonaSnapshotsForPrompt(input: {
  personas: Array<{
    name: string;
    state: string;
    status: 'draft' | 'published';
    chapterStates?: PersonaChapterStateRecord[];
  }>;
  currentChapterNo?: number;
  mode?: 'all_published' | 'active_only';
}): Array<{ name: string; line: string; asOfChapterNo: number | null }> {
  const mode = input.mode ?? 'all_published';
  const asOf = input.currentChapterNo && input.currentChapterNo > 0 ? input.currentChapterNo : null;
  const filtered =
    mode === 'all_published'
      ? input.personas.filter((persona) => persona.status === 'published')
      : input.personas;

  return filtered.map((persona) => {
    const record =
      asOf !== null ? resolvePersonaSnapshotAsOfChapter(persona.chapterStates, asOf) : null;
    return {
      name: persona.name,
      line: formatPersonaSnapshotPromptLine(persona.name, record, persona.state),
      asOfChapterNo: record?.chapterNo ?? null,
    };
  });
}
