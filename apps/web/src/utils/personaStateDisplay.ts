const SNAPSHOT_FIELDS = ['clothing', 'appearance', 'status', 'location', 'possessions'] as const;

type PersonaSnapshotFields = Partial<Record<(typeof SNAPSHOT_FIELDS)[number], string>>;

export const PERSONA_STATE_INCOMPLETE_HINT = '状态内容不完整，建议重新生成人物状态';

const STATUS_LABEL_RE = /^(?:最新)?(?:人物)?状态\s*[：:]\s*/u;
const FENCED_JSON_RE = /```(?:json)?\s*([\s\S]*?)```/i;
const SNAPSHOT_JSON_START_RE = /\{(?=\s*"(?:clothing|appearance|status|location|possessions)"\s*:)/;

const FIELD_LABELS: Record<(typeof SNAPSHOT_FIELDS)[number], string> = {
  clothing: '着装',
  appearance: '外貌',
  status: '状态',
  location: '位置',
  possessions: '持有',
};

function stripContainer(text: string): string {
  const withoutLabel = text.trim().replace(STATUS_LABEL_RE, '').trim();
  const fenced = withoutLabel.match(FENCED_JSON_RE);
  if (fenced) {
    return fenced[1].trim();
  }
  if (/^```/.test(withoutLabel)) {
    return withoutLabel
      .replace(/^```(?:json)?[ \t]*\r?\n?/i, '')
      .replace(/```\s*$/u, '')
      .trim();
  }
  return withoutLabel;
}

function pickSnapshotFields(parsed: unknown): PersonaSnapshotFields {
  const snapshot: PersonaSnapshotFields = {};
  if (typeof parsed !== 'object' || parsed === null) {
    return snapshot;
  }
  const record = parsed as Record<string, unknown>;
  for (const key of SNAPSHOT_FIELDS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      snapshot[key] = value.trim();
    }
  }
  return snapshot;
}

function buildSummaryLine(snapshot: PersonaSnapshotFields): string {
  const parts: string[] = [];
  for (const key of SNAPSHOT_FIELDS) {
    const value = snapshot[key];
    if (value) {
      parts.push(`${FIELD_LABELS[key]}：${value}`);
    }
  }
  return parts.join('；');
}

export function formatPersonaStateDisplay(state: string | undefined | null): string {
  const trimmed = state?.trim();
  if (!trimmed || trimmed === '待更新') {
    return '待更新';
  }

  const candidate = stripContainer(trimmed);
  if (candidate.startsWith('{')) {
    try {
      const summaryLine = buildSummaryLine(pickSnapshotFields(JSON.parse(candidate)));
      if (summaryLine) {
        return summaryLine;
      }
    } catch {
      return PERSONA_STATE_INCOMPLETE_HINT;
    }
  } else {
    // 混合文本（如「着装：斗篷；{"clothing":...」）也不能把 JSON 片段直接漏给作者。
    const jsonStart = candidate.search(SNAPSHOT_JSON_START_RE);
    if (jsonStart >= 0) {
      try {
        const summaryLine = buildSummaryLine(
          pickSnapshotFields(JSON.parse(candidate.slice(jsonStart)))
        );
        if (summaryLine) {
          return summaryLine;
        }
      } catch {
        // fall through to the incomplete hint
      }
      return PERSONA_STATE_INCOMPLETE_HINT;
    }
  }

  return trimmed;
}
