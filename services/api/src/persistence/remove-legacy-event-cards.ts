import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

type JsonMember = { key: string; start: number; end: number; valueStart: number };
type Edit = { start: number; end: number };

/** Parse positions without reserializing values, which may exceed JavaScript's numeric precision. */
function readObjectMembers(text: string, objectStart: number): JsonMember[] {
  let pos = objectStart + 1;
  const whitespace = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
  };
  const string = () => {
    const start = pos++;
    while (pos < text.length) {
      const ch = text[pos++];
      if (ch === '\\') pos++;
      else if (ch === '"') return JSON.parse(text.slice(start, pos)) as string;
    }
    throw new Error('JSON 字符串未闭合');
  };
  const skipValue = () => {
    if (text[pos] === '{' || text[pos] === '[') {
      let depth = 0;
      do {
        const ch = text[pos];
        if (ch === '"') string();
        else {
          pos++;
          if (ch === '{' || ch === '[') depth++;
          if (ch === '}' || ch === ']') depth--;
        }
      } while (depth > 0 && pos < text.length);
      if (depth !== 0) throw new Error('JSON 结构未闭合');
    } else if (text[pos] === '"') {
      string();
    } else {
      while (pos < text.length && !/[\s,}\]]/.test(text[pos])) pos++;
    }
  };
  whitespace();
  const members: JsonMember[] = [];
  while (text[pos] !== '}') {
    const memberStart = pos;
    const key = string();
    whitespace();
    if (text[pos++] !== ':') throw new Error('JSON 对象格式无效');
    whitespace();
    const valueStart = pos;
    skipValue();
    members.push({ key, start: memberStart, end: pos, valueStart });
    whitespace();
    if (text[pos] !== ',') break;
    pos++;
    whitespace();
  }
  if (text[pos] !== '}') throw new Error('JSON 对象未闭合');
  return members;
}

function removeMembers(members: JsonMember[], keys: Set<string>, edits: Edit[]): void {
  for (let i = 0; i < members.length; ) {
    if (!keys.has(members[i].key)) {
      i++;
      continue;
    }
    const first = i;
    while (i + 1 < members.length && keys.has(members[i + 1].key)) i++;
    const last = i;
    if (last + 1 < members.length) {
      edits.push({ start: members[first].start, end: members[last + 1].start });
    } else if (first > 0) {
      edits.push({ start: members[first - 1].end, end: members[last].end });
    } else {
      edits.push({ start: members[first].start, end: members[last].end });
    }
    i++;
  }
}

/** Remove only legacy fields while retaining all other original JSON text. */
export function removeLegacyEventCardsFromJson(path: string): void {
  if (!existsSync(path)) return;
  const raw = readFileSync(path, 'utf8');
  try {
    JSON.parse(raw);
  } catch {
    return;
  }
  const rootStart = raw.search(/\S/);
  if (rootStart < 0 || raw[rootStart] !== '{') return;
  const root = readObjectMembers(raw, rootStart);
  const edits: Edit[] = [];
  removeMembers(root, new Set(['eventCards']), edits);
  for (const settings of root.filter((member) => member.key === 'settings')) {
    if (raw[settings.valueStart] !== '{') continue;
    for (const project of readObjectMembers(raw, settings.valueStart)) {
      if (raw[project.valueStart] === '{') {
        removeMembers(
          readObjectMembers(raw, project.valueStart),
          new Set(['eventCardMemoryEnabled', 'generateEventCardsOnSave']),
          edits
        );
      }
    }
  }
  if (edits.length === 0) return;
  let cleaned = raw;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    cleaned = cleaned.slice(0, edit.start) + cleaned.slice(edit.end);
  }
  JSON.parse(cleaned);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, cleaned, { encoding: 'utf8', flag: 'wx' });
    if (readFileSync(path, 'utf8') !== raw) {
      throw new Error('JSON 工作区在事件卡清理期间发生变化，请重试');
    }
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
