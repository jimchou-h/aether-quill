export interface FrozenWritingStyleGuide {
  version: number;
  entryIds: string[];
  block: string;
}

/** 区分“未声明冻结”和“声明了但载荷不合法”，后者不得回退当前指南。 */
export function resolveFrozenWritingStyleGuide(raw: unknown): {
  provided: boolean;
  guide?: FrozenWritingStyleGuide;
} {
  const provided = raw !== undefined && raw !== null;
  if (!provided) {
    return { provided: false };
  }
  const guide = readFrozenWritingStyleGuide(raw);
  return guide ? { provided: true, guide } : { provided: true };
}

/** 改写任务在开始时冻结指南，避免任务中途的设置保存改变后续段落。 */
export function readFrozenWritingStyleGuide(raw: unknown): FrozenWritingStyleGuide | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const row = raw as Record<string, unknown>;
  const version =
    typeof row.version === 'number' && Number.isInteger(row.version) && row.version >= 0
      ? row.version
      : undefined;
  if (version === undefined || typeof row.block !== 'string') {
    return undefined;
  }
  // 空 block 是「当时没有指南」的显式冻结；缺失或类型错误则视为非法快照。
  const block = row.block.trim();
  if (block && !Array.isArray(row.entryIds)) {
    return undefined;
  }
  const entryIds = Array.isArray(row.entryIds)
    ? row.entryIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  return { version, entryIds: block ? entryIds : [], block };
}
