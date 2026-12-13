/**
 * 章节摘要语义记忆 — Qdrant 独立点位
 *
 * - **写入**：API 在「生成摘要」、章节正文保存/优化应用后调用 `indexChapterSummaryInQdrant`
 * - **读取**：`buildNarrativeContextText` 通过 `retrieveMemoryChapterSummaries` 按当前写作意图检索相关历史章
 *
 * 与「近期章节摘要」区别：近期是确定性取最近 N 章；语义记忆是向量相似度补充，且排除已注入的近期章。
 */

import { getEmbeddingProvider } from '@aether-quill/model-providers';
import { createHash } from 'node:crypto';
import {
  CHAPTER_SUMMARY_DOC_TYPE,
  createQdrantClientFromEnv,
  ensureProjectChunkCollection,
  projectChunksCollectionName,
} from '../retrieval/qdrant-client';
import {
  deriveChapterSummaryIndexEntries,
  DISCUSSION_SEMANTIC_MIN_SCORE,
  DISCUSSION_SUMMARY_ENTRY_DOC_TYPE,
  getResolvedRagInfrastructureEnv,
  type DiscussionSemanticHit,
} from '@aether-quill/config';
import { MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS } from '../retrieval/knowledge-retrieval';
import type { ChapterSummaryInput } from './prior-chapter-summaries';

function stablePointId(projectId: string, chapterNo: number): string {
  const hex = createHash('sha256')
    .update(`${projectId}::chapter-summary::${chapterNo}`)
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function indexChapterSummaryInQdrant(input: {
  projectId: string;
  chapterNo: number;
  title: string;
  summary: string;
}): Promise<void> {
  const summary = input.summary.trim();
  if (!summary) {
    return;
  }

  const env = getResolvedRagInfrastructureEnv();
  const client = createQdrantClientFromEnv(env);
  const collection = projectChunksCollectionName(input.projectId);
  const documentId = `chapter-summary:${input.chapterNo}`;

  const provider = getEmbeddingProvider();
  const { embeddings } = await provider.embed([summary]);
  const vector = embeddings[0];
  if (!vector?.length) {
    return;
  }

  await ensureProjectChunkCollection(client, collection, vector.length);

  await client.delete(collection, {
    filter: {
      must: [{ key: 'document_id', match: { value: documentId } }],
    },
  });

  const now = new Date().toISOString();
  await client.upsert(collection, {
    wait: true,
    points: [
      {
        id: stablePointId(input.projectId, input.chapterNo),
        vector,
        payload: {
          project_id: input.projectId,
          document_id: documentId,
          document_type: CHAPTER_SUMMARY_DOC_TYPE,
          doc_type: CHAPTER_SUMMARY_DOC_TYPE,
          chunk_id: `${documentId}:0`,
          chapter_no: input.chapterNo,
          content: summary,
          docTitle: input.title,
          section: 'summary',
          language: (process.env.DEFAULT_LANGUAGE || 'zh').trim() || 'zh',
          created_at: now,
          embedding: vector,
        },
      },
    ],
  });
}

export { DISCUSSION_SUMMARY_ENTRY_DOC_TYPE } from '@aether-quill/config';

function stableEntryPointId(
  projectId: string,
  chapterNo: number,
  kind: string,
  index: number
): string {
  const hex = createHash('sha256')
    .update(`${projectId}::discussion-entry::${chapterNo}::${kind}::${index}`)
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 把三行摘要派生的「未收线/人物」条目分条写入 Qdrant。
 * 与整章摘要点位隔离；摘要被人工修改后整章重灌，旧条目先删后写。
 */
export async function indexDiscussionSummaryEntriesInQdrant(input: {
  projectId: string;
  chapterNo: number;
  title: string;
  summary: string;
}): Promise<void> {
  const entries = deriveChapterSummaryIndexEntries({
    projectId: input.projectId,
    chapterNo: input.chapterNo,
    summary: input.summary,
  });
  const env = getResolvedRagInfrastructureEnv();
  const client = createQdrantClientFromEnv(env);
  const collection = projectChunksCollectionName(input.projectId);

  // 先清理旧条目，即使新摘要没有可索引条目也要清掉过期向量。
  try {
    await client.delete(collection, {
      filter: {
        must: [
          { key: 'doc_type', match: { value: DISCUSSION_SUMMARY_ENTRY_DOC_TYPE } },
          { key: 'chapter_no', match: { value: input.chapterNo } },
        ],
      },
    });
  } catch {
    // 集合尚未建立时没有旧条目可清。
  }
  if (entries.length === 0) {
    return;
  }

  const provider = getEmbeddingProvider();
  const { embeddings } = await provider.embed(entries.map((entry) => entry.text));
  if (embeddings.length !== entries.length) {
    return;
  }
  const vectorLength = embeddings[0]?.length ?? 0;
  if (!vectorLength) {
    return;
  }
  await ensureProjectChunkCollection(client, collection, vectorLength);

  const now = new Date().toISOString();
  const points = entries.map((entry, index) => ({
    id: stableEntryPointId(input.projectId, entry.chapterNo, entry.kind, index),
    vector: embeddings[index],
    payload: {
      project_id: input.projectId,
      document_id: `discussion-entry:${entry.chapterNo}:${entry.kind}:${index}`,
      document_type: DISCUSSION_SUMMARY_ENTRY_DOC_TYPE,
      doc_type: DISCUSSION_SUMMARY_ENTRY_DOC_TYPE,
      chapter_no: entry.chapterNo,
      entry_text: entry.text,
      entry_kind: entry.kind,
      entry_field: entry.field,
      summary_fingerprint: entry.summaryFingerprint,
      docTitle: input.title,
      content: entry.text,
      chunk_id: `discussion-entry:${entry.chapterNo}:${index}`,
      created_at: now,
      embedding: embeddings[index],
    },
  }));
  await client.upsert(collection, { wait: true, points });
}

export type MemoryChapterSummaryRetrieveOpts = {
  currentChapterNo?: number;
  maxCount: number;
  /** 已在「近期章节摘要」池中的章号，语义记忆池不再重复注入 */
  excludeChapterNos?: Iterable<number>;
  onUnavailable?: () => void;
};

/** 将向量检索原始行过滤为语义记忆章节列表（可单测，不依赖 Qdrant） */
export function pickMemoryChapterSummariesFromSearchRows(
  rows: unknown[],
  opts: MemoryChapterSummaryRetrieveOpts
): ChapterSummaryInput[] {
  const maxCount = Number.isFinite(opts.maxCount) ? Math.trunc(opts.maxCount) : 0;
  if (maxCount <= 0) {
    return [];
  }

  const current = opts.currentChapterNo ?? Number.MAX_SAFE_INTEGER;
  const exclude = new Set<number>();
  if (opts.excludeChapterNos) {
    for (const n of opts.excludeChapterNos) {
      if (Number.isFinite(n) && n > 0) {
        exclude.add(Math.trunc(n));
      }
    }
  }

  const out: ChapterSummaryInput[] = [];
  const seen = new Set<number>();

  for (const raw of rows) {
    const p = raw as { payload?: Record<string, unknown> };
    const payload = p.payload ?? {};
    const chapterNo = Number(payload.chapter_no);
    if (!Number.isFinite(chapterNo) || chapterNo <= 0 || chapterNo >= current) {
      continue;
    }
    if (exclude.has(chapterNo) || seen.has(chapterNo)) {
      continue;
    }
    seen.add(chapterNo);
    out.push({
      chapterNo,
      title: String(payload.docTitle ?? `第${chapterNo}章`),
      summary: String(payload.content ?? '').trim(),
    });
    if (out.length >= maxCount) {
      break;
    }
  }

  return out;
}

export async function retrieveMemoryChapterSummaries(
  projectId: string,
  query: string,
  opts: MemoryChapterSummaryRetrieveOpts
): Promise<ChapterSummaryInput[]> {
  const maxCount = Number.isFinite(opts.maxCount) ? Math.trunc(opts.maxCount) : 0;
  const embedText = query.trim().slice(0, MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS);
  if (maxCount <= 0 || !embedText) {
    return [];
  }

  const excludeSize = opts.excludeChapterNos
    ? [...opts.excludeChapterNos].filter((n) => Number.isFinite(n) && n > 0).length
    : 0;

  const env = getResolvedRagInfrastructureEnv();
  const client = createQdrantClientFromEnv(env);
  const collection = projectChunksCollectionName(projectId);

  try {
    const provider = getEmbeddingProvider();
    const { embeddings } = await provider.embed([embedText]);
    const vector = embeddings[0];
    if (!vector?.length) {
      opts.onUnavailable?.();
      return [];
    }

    await ensureProjectChunkCollection(client, collection, vector.length);

    const res = await client.search(collection, {
      vector,
      limit: maxCount + excludeSize + 5,
      with_payload: true,
      filter: {
        must: [
          { key: 'project_id', match: { value: projectId } },
          { key: 'doc_type', match: { value: CHAPTER_SUMMARY_DOC_TYPE } },
        ],
      },
    });

    const rows = Array.isArray(res)
      ? res
      : res && typeof res === 'object' && 'points' in res
        ? ((res as { points?: unknown }).points as unknown[])
        : [];

    return pickMemoryChapterSummariesFromSearchRows(rows, opts);
  } catch (error) {
    console.error(
      'Memory chapter summary retrieve unavailable',
      error instanceof Error ? error.name : 'unknown'
    );
    opts.onUnavailable?.();
    return [];
  }
}

/** 只接受结构正确、指纹完整的向量行（可单测）。 */
export function pickDiscussionEntryHitsFromSearchRows(
  rows: unknown[],
  opts: {
    targetChapterNo: number;
    maxCount: number;
    minScore?: number;
    /** 当前章节摘要指纹；提供时先丢弃过期版本，再按章计数。 */
    chapterFingerprints?: Record<string, string>;
  }
): DiscussionSemanticHit[] {
  const minScore = Number.isFinite(opts.minScore)
    ? Number(opts.minScore)
    : DISCUSSION_SEMANTIC_MIN_SCORE;
  const maxCount = Math.max(0, Math.trunc(opts.maxCount));
  if (maxCount === 0) {
    return [];
  }
  const byChapter = new Map<number, DiscussionSemanticHit[]>();
  const seen = new Set<string>();
  for (const raw of rows) {
    const item = raw as {
      payload?: Record<string, unknown>;
      score?: number;
    };
    const payload = item.payload ?? {};
    const chapterNo = Number(payload.chapter_no);
    const text = String(payload.entry_text ?? '').trim();
    const fingerprint = String(payload.summary_fingerprint ?? '').trim();
    const kind = payload.entry_kind === 'character' ? 'character' : 'open_thread';
    const field = payload.entry_field === 'characters' ? 'characters' : 'openThreads';
    const key = `${chapterNo}:${kind}:${text}`;
    const score = Number(item.score);
    if (
      !Number.isFinite(chapterNo) ||
      chapterNo <= 0 ||
      chapterNo >= opts.targetChapterNo ||
      !text ||
      !fingerprint ||
      !Number.isFinite(score) ||
      score < minScore ||
      seen.has(key)
    ) {
      continue;
    }
    // 摘要已更新的旧索引先在这里剔除，避免它们占用按章名额或挤掉新版本。
    if (opts.chapterFingerprints) {
      const expected = opts.chapterFingerprints[String(Math.trunc(chapterNo))];
      // 该章已没有当前摘要（或调用方未提供指纹）时，条目同样属于过期索引。
      if (!expected || expected !== fingerprint) {
        continue;
      }
    }
    seen.add(key);
    const no = Math.trunc(chapterNo);
    const hits = byChapter.get(no) ?? [];
    hits.push({ chapterNo: no, kind, field, text, fingerprint, score });
    byChapter.set(no, hits);
  }
  // 按章归并后再限额，避免同一章的多条命中占满额度导致其它章召回不到。
  return [...byChapter.entries()]
    .sort(
      (a, b) =>
        Math.max(...b[1].map((hit) => hit.score)) - Math.max(...a[1].map((hit) => hit.score))
    )
    .slice(0, maxCount)
    .flatMap(([, hits]) => hits.sort((a, b) => b.score - a.score));
}

/**
 * 逐页扩容召回：过期索引或同章重复条目可能占满首屏，此时继续翻页直到
 * 有效章数达标、页未取满或达到上限，避免旧的过期行把有效旧章挡在筛选之外。
 */
export async function pickDiscussionEntryHitsWithRefill(
  fetchRows: (limit: number) => Promise<unknown[]>,
  opts: {
    targetChapterNo: number;
    maxCount: number;
    minScore?: number;
    chapterFingerprints?: Record<string, string>;
  }
): Promise<DiscussionSemanticHit[]> {
  const maxCount = Math.max(0, Math.trunc(opts.maxCount));
  if (maxCount === 0) {
    return [];
  }
  const maxLimit = maxCount * 32 + 32;
  let limit = Math.min(maxCount * 3 + 5, maxLimit);
  for (;;) {
    const rows = await fetchRows(limit);
    const picked = pickDiscussionEntryHitsFromSearchRows(rows, opts);
    const distinctChapters = new Set(picked.map((hit) => hit.chapterNo)).size;
    if (distinctChapters >= maxCount || rows.length < limit || limit >= maxLimit) {
      return picked;
    }
    limit = Math.min(limit * 2, maxLimit);
  }
}

/** 描述性指代（如「落潮后才能打开水闸的那件东西」）走分条向量召回。 */
export async function retrieveDiscussionEntryHits(
  projectId: string,
  query: string,
  opts: {
    targetChapterNo: number;
    maxCount: number;
    chapterFingerprints?: Record<string, string>;
  }
): Promise<DiscussionSemanticHit[]> {
  const embedText = query.trim().slice(0, MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS);
  if (!embedText || opts.maxCount <= 0) {
    return [];
  }
  try {
    const env = getResolvedRagInfrastructureEnv();
    const client = createQdrantClientFromEnv(env);
    const collection = projectChunksCollectionName(projectId);
    const provider = getEmbeddingProvider();
    const { embeddings } = await provider.embed([embedText]);
    const vector = embeddings[0];
    if (!vector?.length) {
      return [];
    }
    await ensureProjectChunkCollection(client, collection, vector.length);
    return await pickDiscussionEntryHitsWithRefill(async (limit) => {
      const res = await client.search(collection, {
        vector,
        limit,
        with_payload: true,
        filter: {
          must: [{ key: 'doc_type', match: { value: DISCUSSION_SUMMARY_ENTRY_DOC_TYPE } }],
        },
      });
      return Array.isArray(res)
        ? res
        : res && typeof res === 'object' && 'points' in res
          ? ((res as { points?: unknown }).points as unknown[])
          : [];
    }, opts);
  } catch (error) {
    console.error(`Discussion entry retrieve failed for ${projectId}:`, error);
    return [];
  }
}
