import { openDB, type IDBPDatabase } from 'idb';

import type {
  DiscussionEvidenceRef,
  DiscussionHistoryMessage,
  DiscussionReferenceChapterReportItem,
} from './api';
import {
  normalizePersonaCardIds,
  normalizePersonaCardReport,
} from '../utils/discussionPersonaCards';
import {
  normalizeReferenceChapterNos,
  normalizeReferenceChapterReport,
} from '../utils/discussionReferenceChapters';

/** 与项目编辑对话完全隔离的独立命名空间：按账号 + 项目 + 目标章恢复会话。 */
export const NEXT_CHAPTER_DISCUSSION_DB_NAME = 'aether-quill-next-chapter-discussion';
export const NEXT_CHAPTER_DISCUSSION_STORE = 'sessions';
export const NEXT_CHAPTER_DISCUSSION_DB_VERSION = 1;
export const NEXT_CHAPTER_DISCUSSION_MAX_MESSAGES = 200;

export interface NextChapterDiscussionSessionRecord {
  key: string;
  messages: DiscussionHistoryMessage[];
  selectedDirection: string;
  /** 作者勾选的角色卡文档标识；无此字段的旧会话从空选开始。 */
  selectedPersonaCardIds?: string[];
  referenceChapterNos?: number[];
  outlineReferenceChapters?: DiscussionReferenceChapterReportItem[];
  outlineDraft: string;
  /** 作者在面板里手改后的大纲；刷新时优先恢复，避免被 AI 原稿覆盖。 */
  editedOutline?: string;
  /** 整理接口返回的本章目标；采纳时以它为准。 */
  outlineGoal?: string;
  evidenceRefs: DiscussionEvidenceRef[];
  updatedAt: string;
}

export interface NextChapterDiscussionStorage {
  load(key: string): Promise<NextChapterDiscussionSessionRecord | null>;
  save(record: NextChapterDiscussionSessionRecord): Promise<void>;
  remove(key: string): Promise<void>;
}

export function nextChapterDiscussionSessionKey(
  userId: string,
  projectId: string,
  targetChapterNo: number
): string {
  return `${userId}:${projectId}:${Math.trunc(Number(targetChapterNo) || 0)}`;
}

export function trimDiscussionMessages(
  messages: DiscussionHistoryMessage[]
): DiscussionHistoryMessage[] {
  return messages
    .filter(
      (message) =>
        message &&
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string'
    )
    .slice(-NEXT_CHAPTER_DISCUSSION_MAX_MESSAGES);
}

export function normalizeNextChapterDiscussionRecord(
  record: unknown,
  key: string
): NextChapterDiscussionSessionRecord | null {
  if (!record || typeof record !== 'object') {
    return null;
  }
  const candidate = record as Partial<NextChapterDiscussionSessionRecord>;
  if (!Array.isArray(candidate.messages)) {
    return null;
  }
  const evidenceRefs = Array.isArray(candidate.evidenceRefs)
    ? candidate.evidenceRefs.filter(
        (ref) => ref && Number.isFinite(ref.chapterNo) && typeof ref.fingerprint === 'string'
      )
    : [];
  const selectedPersonaCardIds = normalizePersonaCardIds(candidate.selectedPersonaCardIds);
  const outlineReferenceChapters = normalizeReferenceChapterReport(
    candidate.outlineReferenceChapters
  );
  return {
    key,
    messages: trimDiscussionMessages(candidate.messages as DiscussionHistoryMessage[]).map(
      (message) => {
        // 报告只随回复保存用于展示，恢复时逐项白名单，避免存档里混入任意字段。
        const report = normalizePersonaCardReport(
          (message as DiscussionHistoryMessage).personaCards
        );
        const referenceChapters = normalizeReferenceChapterReport(message.referenceChapters);
        return {
          role: message.role,
          content: message.content,
          ...(message.incomplete ? { incomplete: true } : {}),
          ...(report ? { personaCards: report } : {}),
          ...(referenceChapters ? { referenceChapters } : {}),
        };
      }
    ),
    selectedDirection:
      typeof candidate.selectedDirection === 'string' ? candidate.selectedDirection : '',
    ...(selectedPersonaCardIds.length > 0 ? { selectedPersonaCardIds } : {}),
    ...(Array.isArray(candidate.referenceChapterNos)
      ? { referenceChapterNos: normalizeReferenceChapterNos(candidate.referenceChapterNos) }
      : {}),
    ...(outlineReferenceChapters ? { outlineReferenceChapters } : {}),
    outlineDraft:
      typeof candidate.outlineDraft === 'string'
        ? candidate.outlineDraft
        : typeof (candidate as Record<string, unknown>).outlineText === 'string'
          ? ((candidate as Record<string, unknown>).outlineText as string)
          : '',
    ...(typeof candidate.editedOutline === 'string'
      ? { editedOutline: candidate.editedOutline }
      : {}),
    // 目标缺失或类型不对一律归一化为空串：采纳侧退回当前话题的最后一问。
    outlineGoal: typeof candidate.outlineGoal === 'string' ? candidate.outlineGoal : '',
    evidenceRefs,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : '',
  };
}

export function createNextChapterDiscussionIdbStorage(
  open: () => Promise<Pick<IDBPDatabase, 'get' | 'put' | 'delete'>> = () =>
    openDB(NEXT_CHAPTER_DISCUSSION_DB_NAME, NEXT_CHAPTER_DISCUSSION_DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(NEXT_CHAPTER_DISCUSSION_STORE)) {
          db.createObjectStore(NEXT_CHAPTER_DISCUSSION_STORE, { keyPath: 'key' });
        }
      },
    })
): NextChapterDiscussionStorage {
  let dbPromise: Promise<Pick<IDBPDatabase, 'get' | 'put' | 'delete'>> | null = null;
  const openDatabase = () => {
    // 打开失败不得缓存：否则故障解除后「重新读取」仍复用同一个失败请求，永远恢复不了。
    dbPromise ??= open().catch((error: unknown) => {
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  };

  return {
    // 查无记录返回 null；打开或读取失败必须抛出，界面才能区分空会话与读取失败。
    async load(key) {
      return normalizeNextChapterDiscussionRecord(
        await (await openDatabase()).get(NEXT_CHAPTER_DISCUSSION_STORE, key),
        key
      );
    },
    async save(record) {
      await (
        await openDatabase()
      ).put(NEXT_CHAPTER_DISCUSSION_STORE, {
        ...record,
        messages: trimDiscussionMessages(record.messages),
      });
    },
    async remove(key) {
      try {
        await (await openDatabase()).delete(NEXT_CHAPTER_DISCUSSION_STORE, key);
      } catch {
        // 内存态已清空，不再写回
      }
    },
  };
}
