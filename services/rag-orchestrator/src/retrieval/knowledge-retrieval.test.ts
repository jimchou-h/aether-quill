import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildChapterOptimizeRetrievalQuery,
  buildEmbeddingRetrievalQuery,
  buildGenerationRetrievalQuery,
  buildRetrievalQuery,
  buildStructuredKnowledgeEvidence,
  formatEvidence,
  isChapterOptimizeTemplateKey,
  isLastOptimizeWindow,
  resolveChapterScopedEmbeddingQuery,
  shouldIncludeNextChapterHead,
  shouldIncludePriorChapterNarrative,
  resolveGenerateRetrievalQuery,
  resolveMemoryChapterSummaryEmbeddingQuery,
  resolveRetrievalMinScore,
  readFrozenRetrievedEvidence,
  readFrozenReferenceMaterials,
  pickFrozenStyleSampleBlock,
  readProjectSystemPromptOverride,
  shouldUseChapterOptimizeRetrievalQuery,
  shouldExcludePersonaCardEvidence,
  isPersonaCardChunk,
  retrieveKnowledgeForDraft,
  MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS,
  MEMORY_CHAPTER_SUMMARY_FALLBACK_CHARS,
} from './knowledge-retrieval';
import {
  buildEffectiveMatchingText,
  supplementPersonaKeywordsFromSource,
} from './persona-keyword-supplement';
import type { ChunkWithEmbedding } from './types';

describe('buildGenerationRetrievalQuery', () => {
  const project = {
    outlineSummary: '大纲A',
    personaProfile: '主角设定',
  };

  it('concatenates user prompt with outline/persona when task is not an object', () => {
    const q = buildGenerationRetrievalQuery('续写战斗场面', project, {
      task: 'chapter.optimize.plan',
    });
    assert.ok(q.includes('续写战斗场面'));
    assert.ok(q.includes('大纲A'));
    assert.ok(q.includes('主角设定'));
  });

  it('uses buildRetrievalQuery when task is a write-style object', () => {
    const q = buildGenerationRetrievalQuery('写一章', project, {
      task: { goal: '揭露反派', pov: '第一人称', mustInclude: ['雨天'] },
    });
    assert.ok(q.includes('写一章'));
    assert.ok(q.includes('揭露反派'));
    assert.ok(q.includes('雨天'));
  });
});

describe('resolveChapterScopedEmbeddingQuery', () => {
  const ctx = {
    chapters: [
      { chapterNo: 1, structuredMatchingText: '  港口 走私  ' },
      { chapterNo: 2, structuredMatchingText: '' },
    ],
  };

  it('returns undefined when no chapter anchor', () => {
    assert.equal(resolveChapterScopedEmbeddingQuery(ctx, NaN, 0), undefined);
  });

  it('prefers task chapterNo over extra', () => {
    assert.equal(resolveChapterScopedEmbeddingQuery(ctx, 1, 2), '港口 走私');
  });

  it('uses extra chapterNo when task invalid', () => {
    assert.equal(resolveChapterScopedEmbeddingQuery(ctx, NaN, 1), '港口 走私');
  });

  it('returns empty string when chapter has no structured text', () => {
    assert.equal(resolveChapterScopedEmbeddingQuery(ctx, 2, 0), '');
  });
});

describe('resolveMemoryChapterSummaryEmbeddingQuery', () => {
  const chapters = [
    { chapterNo: 11, structuredMatchingText: '港口 走私 杨幂', summary: '很长的摘要'.repeat(100) },
    { chapterNo: 12, structuredMatchingText: '', summary: '第十二章摘要' },
  ];

  it('prefers structuredMatchingText for current chapter', () => {
    assert.equal(
      resolveMemoryChapterSummaryEmbeddingQuery({
        currentChapterNo: 11,
        chapters,
      }),
      '港口 走私 杨幂'
    );
  });

  it('falls back to summary prefix when structured text missing', () => {
    const got = resolveMemoryChapterSummaryEmbeddingQuery({
      currentChapterNo: 12,
      chapters,
    });
    assert.equal(got, '第十二章摘要');
  });

  it('falls back to prompt when no chapter anchor', () => {
    assert.equal(
      resolveMemoryChapterSummaryEmbeddingQuery({
        chapters,
        fallbackPrompt: '优化节奏与对话',
      }),
      '优化节奏与对话'
    );
  });

  it('truncates long structured text to embed max chars', () => {
    const long = '词'.repeat(MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS + 50);
    const got = resolveMemoryChapterSummaryEmbeddingQuery({
      currentChapterNo: 11,
      chapters: [{ chapterNo: 11, structuredMatchingText: long }],
    });
    assert.equal(got.length, MEMORY_CHAPTER_SUMMARY_EMBED_MAX_CHARS);
  });

  it('truncates fallback prompt', () => {
    const got = resolveMemoryChapterSummaryEmbeddingQuery({
      chapters: [],
      fallbackPrompt: 'x'.repeat(MEMORY_CHAPTER_SUMMARY_FALLBACK_CHARS + 100),
    });
    assert.equal(got.length, MEMORY_CHAPTER_SUMMARY_FALLBACK_CHARS);
  });

  it('returns empty when nothing available', () => {
    assert.equal(
      resolveMemoryChapterSummaryEmbeddingQuery({
        currentChapterNo: 99,
        chapters,
      }),
      ''
    );
  });
});

describe('buildChapterOptimizeRetrievalQuery', () => {
  const project = {
    outlineSummary: '卷一',
    personaProfile: '主角',
  };

  it('uses summary and instruction without full chapter body', () => {
    const q = buildChapterOptimizeRetrievalQuery(project, {
      chapterNo: 3,
      title: '风起',
      instruction: '加强对话张力',
      chapterSummary: '主角与反派首次对峙。',
    });
    assert.ok(q.includes('第3章'));
    assert.ok(q.includes('风起'));
    assert.ok(q.includes('加强对话张力'));
    assert.ok(q.includes('主角与反派首次对峙'));
    assert.ok(q.includes('卷一'));
    assert.ok(q.includes('主角'));
    assert.ok(!q.includes('<chapter-original>'));
  });
});

describe('resolveGenerateRetrievalQuery', () => {
  const project = {
    outlineSummary: '卷一',
    personaProfile: '主角',
  };

  it('treats direct-draft as chapter optimize retrieval', () => {
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.direct-draft'), true);
    assert.equal(shouldUseChapterOptimizeRetrievalQuery('chapter.optimize.direct-draft'), true);
  });

  it('treats auto-loop keys as chapter optimize retrieval so the dialog instruction is the query', () => {
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.loop.plan'), true);
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.loop.draft'), true);
    assert.equal(shouldUseChapterOptimizeRetrievalQuery('chapter.optimize.loop.plan'), true);
    assert.equal(shouldUseChapterOptimizeRetrievalQuery('chapter.optimize.loop.draft'), true);
  });

  it('treats workbench keys as chapter optimize retrieval without next-chapter head', () => {
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.workbench-draft-sex'), true);
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.workbench-draft-prose'), true);
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.workbench-review'), true);
    assert.equal(isChapterOptimizeTemplateKey('chapter.optimize.workbench-fix-span'), true);
    assert.equal(
      shouldUseChapterOptimizeRetrievalQuery('chapter.optimize.workbench-draft-sex'),
      true
    );
    assert.equal(
      shouldIncludeNextChapterHead({ templateKey: 'chapter.optimize.workbench-draft-sex' }),
      false
    );
    assert.equal(
      shouldIncludeNextChapterHead({ templateKey: 'chapter.optimize.workbench-review' }),
      false
    );
    assert.equal(shouldIncludePriorChapterNarrative('chapter.optimize.workbench-draft-sex'), false);
    assert.equal(shouldIncludePriorChapterNarrative('chapter.optimize.draft'), true);
  });

  it('does not inject next-chapter head into auto-loop diagnose', () => {
    assert.equal(
      shouldIncludeNextChapterHead({ templateKey: 'chapter.optimize.loop.plan' }),
      false
    );
    assert.equal(
      shouldIncludeNextChapterHead({
        templateKey: 'chapter.optimize.loop.plan',
        extra: { windowIndex: 3, windowTotal: 3 },
      }),
      false
    );
  });

  it('injects next-chapter head only for the last auto-loop rewrite window', () => {
    assert.equal(
      shouldIncludeNextChapterHead({
        templateKey: 'chapter.optimize.loop.draft',
        extra: { windowIndex: 2, windowTotal: 3 },
      }),
      false
    );
    assert.equal(
      shouldIncludeNextChapterHead({
        templateKey: 'chapter.optimize.loop.draft',
        extra: { windowIndex: 3, windowTotal: 3 },
      }),
      true
    );
    assert.equal(
      shouldIncludeNextChapterHead({ templateKey: 'chapter.optimize.loop.draft' }),
      true
    );
    assert.equal(isLastOptimizeWindow({ windowIndex: 1, windowTotal: 1 }), true);
  });

  it('keeps next-chapter head for whole-chapter optimize plan/draft', () => {
    assert.equal(shouldIncludeNextChapterHead({ templateKey: 'chapter.optimize.plan' }), true);
    assert.equal(shouldIncludeNextChapterHead({ templateKey: 'chapter.optimize.draft' }), true);
    assert.equal(
      shouldIncludeNextChapterHead({
        templateKey: 'chapter.optimize.loop.draft',
        extra: { includeNextChapterHead: false, windowIndex: 3, windowTotal: 3 },
      }),
      false
    );
  });

  it('direct-draft uses instruction and summary instead of chapter-original body', () => {
    const chapterBody = `<chapter-original>\n${'很长的章节正文内容'.repeat(80)}\n</chapter-original>`;
    const q = resolveGenerateRetrievalQuery({
      templateKey: 'chapter.optimize.direct-draft',
      prompt: `【用户优化要求】\n加强对话\n${chapterBody}`,
      projectCtx: project,
      extra: {
        retrievalInstruction: '加强对话张力',
        retrievalChapterTitle: '风起',
        retrievalChapterSummary: '主角与反派首次对峙。',
        chapterNo: 3,
      },
    });
    assert.ok(q.includes('加强对话张力'));
    assert.ok(q.includes('主角与反派首次对峙'));
    assert.ok(!q.includes('<chapter-original>'));
    assert.ok(!q.includes('很长的章节正文内容很长的章节正文内容'));
  });

  it('auto-loop uses the dialog instruction instead of the indexed chapter body', () => {
    const indexedBody = `<indexed-chapter>\n${'带编号的章节正文内容'.repeat(80)}\n</indexed-chapter>`;
    const q = resolveGenerateRetrievalQuery({
      templateKey: 'chapter.optimize.loop.plan',
      prompt: `【用户优化要求】\n收紧节奏\n${indexedBody}`,
      projectCtx: project,
      extra: {
        retrievalInstruction: '收紧节奏，减少解释性叙述',
        retrievalChapterTitle: '雨夜',
        retrievalChapterSummary: '雨夜对峙。',
        chapterNo: 12,
      },
    });
    assert.ok(q.includes('收紧节奏，减少解释性叙述'));
    assert.ok(q.includes('雨夜对峙'));
    assert.ok(!q.includes('<indexed-chapter>'));
    assert.ok(!q.includes('带编号的章节正文内容带编号的章节正文内容'));
  });
});

describe('formatEvidence', () => {
  it('includes chunk_id and doc title', () => {
    const chunks: ChunkWithEmbedding[] = [
      {
        id: 'doc-1-seg-0',
        documentId: 'doc-1',
        content: '正文片段',
        embedding: [],
        metadata: { docTitle: '第一章草稿' },
      },
    ];
    const text = formatEvidence(chunks);
    assert.ok(text.includes('chunk_id=doc-1-seg-0'));
    assert.ok(text.includes('doc=第一章草稿'));
    assert.ok(text.includes('正文片段'));
  });
});

describe('buildStructuredKnowledgeEvidence', () => {
  const docs = [
    { id: 'd1', title: '世界观：旧港口设定集', content: '全文A', docType: 'world_setting' },
    { id: 'd2', title: '人物小传：林策', content: '全文B', docType: 'persona_card' },
    { id: 'd3', title: '无关文档', content: '全文C', docType: 'other' },
  ];

  it('returns empty when structured text missing', () => {
    const r = buildStructuredKnowledgeEvidence(1, {
      chapterNo: 1,
      chapters: [{ chapterNo: 1 }],
      knowledgeDocuments: docs,
    });
    assert.equal(r.retrievalSkippedNoStructured, true);
    assert.equal(r.evidenceText, '');
    assert.deepEqual(r.titleMatchedDocumentIds, []);
  });

  it('hits persona card when effective text includes rule-supplemented name (AI missed keyword)', () => {
    const { supplementedKeywords } = supplementPersonaKeywordsFromSource(
      '林策在旧港口走私。',
      [{ id: 'd2', title: '人物小传：林策', docType: 'persona_card' }],
      []
    );
    const effective = buildEffectiveMatchingText('旧港口 走私', supplementedKeywords);
    const r = buildStructuredKnowledgeEvidence(2, {
      chapterNo: 2,
      chapters: [{ chapterNo: 2, structuredMatchingText: effective }],
      knowledgeDocuments: docs,
    });
    assert.ok(r.evidenceText.includes('canonical_character=林策'));
    assert.ok(r.titleMatchedDocumentIds.includes('d2'));
  });

  it('injects top title-matched full documents', () => {
    const r = buildStructuredKnowledgeEvidence(2, {
      chapterNo: 2,
      chapters: [{ chapterNo: 2, structuredMatchingText: '旧港口 林策' }],
      knowledgeDocuments: docs,
    });
    assert.equal(r.retrievalSkippedNoStructured, undefined);
    assert.ok(r.evidenceText.includes('document_id=d1'));
    assert.ok(r.evidenceText.includes('全文A'));
    assert.ok(r.evidenceText.includes('canonical_character=林策'));
    assert.ok(r.evidenceText.includes('角色卡·林策'));
    assert.ok(r.titleMatchedDocumentIds.includes('d1'));
    assert.ok(r.titleMatchedDocumentIds.includes('d2'));
    assert.equal(r.titleMatchedDocumentIds.includes('d3'), false);
    for (const id of r.evidenceDocumentIds) {
      assert.ok(r.titleMatchedDocumentIds.includes(id));
    }
  });

  it('adds multi-persona preamble and canonical anchors for matched persona cards', () => {
    const personaDocs = Array.from({ length: 4 }, (_, i) => ({
      id: `p${i + 1}`,
      title: `人物小传：角色${i + 1}`,
      content: `角色${i + 1}设定，马甲：化名${i + 1}`,
      docType: 'persona_card',
    }));
    const r = buildStructuredKnowledgeEvidence(
      1,
      {
        chapterNo: 1,
        chapters: [{ chapterNo: 1, structuredMatchingText: '角色1 角色2 角色3 角色4' }],
        knowledgeDocuments: personaDocs,
      },
      { personaTopN: 10, otherTopN: 0 }
    );
    assert.equal(r.titleMatchedDocumentIds.length, 4);
    assert.ok(r.evidenceText.includes('多角色设定须知'));
    assert.ok(r.evidenceText.includes('canonical_character=角色2'));
    assert.ok(r.evidenceText.includes('马甲：化名2'));
    for (const id of r.evidenceDocumentIds) {
      assert.ok(r.titleMatchedDocumentIds.includes(id));
    }
  });

  it('injects all title-matched persona cards even when personaTopN is 10', () => {
    const personaDocs = Array.from({ length: 15 }, (_, i) => ({
      id: `p${i + 1}`,
      title: `人物小传：角色${i + 1}`,
      content: `角色${i + 1}设定全文`,
      docType: 'persona_card',
    }));
    const r = buildStructuredKnowledgeEvidence(
      1,
      {
        chapterNo: 1,
        chapters: [
          {
            chapterNo: 1,
            structuredMatchingText: Array.from({ length: 15 }, (_, i) => `角色${i + 1}`).join(' '),
          },
        ],
        knowledgeDocuments: personaDocs,
      },
      { personaTopN: 10, otherTopN: 0 }
    );
    assert.equal(r.titleMatchedDocumentIds.length, 15);
    assert.equal(r.evidenceDocumentIds.length, 15);
  });
});

describe('buildRetrievalQuery', () => {
  it('joins goal and task fields without outline or persona profile', () => {
    const q = buildRetrievalQuery({
      goal: '逃亡',
      pov: '第三人称',
      mustInclude: ['雨天'],
      appearingCharacters: ['林策', '反派'],
    });
    assert.ok(q.includes('逃亡'));
    assert.ok(q.includes('第三人称'));
    assert.ok(q.includes('雨天'));
    assert.ok(q.includes('林策'));
    assert.ok(q.includes('反派'));
    assert.ok(!q.includes('卷一大纲全文'));
    assert.ok(!q.includes('主角长篇设定'));
  });
});

describe('buildEmbeddingRetrievalQuery', () => {
  const project = {
    outlineSummary: '大纲A'.repeat(200),
    personaProfile: '人物B'.repeat(200),
  };

  it('includes user prompt and task fields but not full outline/persona', () => {
    const q = buildEmbeddingRetrievalQuery('续写', project, {
      task: {
        goal: '揭露反派',
        mustInclude: ['密室'],
        appearingCharacters: ['林天'],
      },
    });
    assert.ok(q.includes('续写'));
    assert.ok(q.includes('揭露反派'));
    assert.ok(q.includes('密室'));
    assert.ok(q.includes('林天'));
    assert.ok(!q.includes(project.outlineSummary));
    assert.ok(!q.includes(project.personaProfile));
  });

  it('omits outline/persona when task is not an object', () => {
    const q = buildEmbeddingRetrievalQuery('仅 prompt', project, { task: 'write.chapter' });
    assert.equal(q, '仅 prompt');
    assert.ok(!q.includes('大纲A'));
  });
});

describe('resolveRetrievalMinScore', () => {
  it('returns explicit value when provided', () => {
    assert.equal(resolveRetrievalMinScore(0.35), 0.35);
    assert.equal(resolveRetrievalMinScore(0), 0);
  });

  it('falls back to env default when not provided', () => {
    const prev = process.env.RETRIEVAL_MIN_SCORE;
    process.env.RETRIEVAL_MIN_SCORE = '0.25';
    try {
      assert.equal(resolveRetrievalMinScore(), 0.25);
    } finally {
      if (prev === undefined) {
        delete process.env.RETRIEVAL_MIN_SCORE;
      } else {
        process.env.RETRIEVAL_MIN_SCORE = prev;
      }
    }
  });
});

describe('readFrozenRetrievedEvidence', () => {
  it('returns undefined when the field is absent so live generate still retrieves', () => {
    assert.equal(readFrozenRetrievedEvidence(undefined), undefined);
    assert.equal(readFrozenRetrievedEvidence({ chapterNo: 3 }), undefined);
  });

  it('freezes empty string as a real snapshot, not as "please retrieve"', () => {
    assert.equal(readFrozenRetrievedEvidence({ frozenRetrievedEvidence: '' }), '');
  });

  it('returns the frozen evidence text when present', () => {
    assert.equal(
      readFrozenRetrievedEvidence({ frozenRetrievedEvidence: '宴会厅陈设' }),
      '宴会厅陈设'
    );
  });
});

describe('readProjectSystemPromptOverride', () => {
  it('returns undefined when the field is absent so live generate keeps project system', () => {
    assert.equal(readProjectSystemPromptOverride(undefined), undefined);
    assert.equal(readProjectSystemPromptOverride({ chapterNo: 3 }), undefined);
  });

  it('accepts empty string as an explicit override', () => {
    assert.equal(readProjectSystemPromptOverride({ projectSystemPromptOverride: '' }), '');
  });
});

describe('F4 readFrozenReferenceMaterials', () => {
  it('returns undefined when the field is absent so live generate still uses current projectCtx', () => {
    assert.equal(readFrozenReferenceMaterials(undefined), undefined);
    assert.equal(readFrozenReferenceMaterials({ chapterNo: 3 }), undefined);
    assert.equal(readFrozenReferenceMaterials({ frozenReferenceMaterials: null }), undefined);
    assert.equal(readFrozenReferenceMaterials({ frozenReferenceMaterials: 'x' }), undefined);
  });

  it('reads the frozen persona / knowledge / style blocks and keeps source materials', () => {
    const frozen = readFrozenReferenceMaterials({
      frozenReferenceMaterials: {
        materials: [
          { kind: 'persona', id: 'p1', title: '甲', text: '冻结角色卡' },
          { kind: 'style', id: 's1', title: '样本', text: '冻结样本' },
        ],
        promptText: '冻结材料全文本',
        personaText: '【人物设定】甲',
        knowledgeText: '冻结知识',
        styleSampleBlock: '【文风参照】\n冻结样本',
        frozenAt: '2026-10-07T00:00:00.000Z',
      },
    });
    assert.ok(frozen);
    assert.equal(frozen?.personaText, '【人物设定】甲');
    assert.equal(frozen?.knowledgeText, '冻结知识');
    assert.equal(frozen?.styleSampleBlock, '【文风参照】\n冻结样本');
    assert.equal(frozen?.materials.length, 2);
    assert.equal(frozen?.frozenAt, '2026-10-07T00:00:00.000Z');
  });

  it('tolerates a partial payload without throwing', () => {
    const frozen = readFrozenReferenceMaterials({
      frozenReferenceMaterials: { personaText: '只有人物' },
    });
    assert.ok(frozen);
    assert.equal(frozen?.personaText, '只有人物');
    assert.equal(frozen?.knowledgeText, '');
    assert.deepEqual(frozen?.materials, []);
  });
});

describe('C4 pickFrozenStyleSampleBlock 按阶段注入冻结文风块', () => {
  const frozen = { styleSampleBlock: '【文风参照】\n冻结样本' };

  it('写作阶段（rewrite / repair）注入冻结文风块', () => {
    assert.equal(
      pickFrozenStyleSampleBlock('chapter.refinement.rewrite', frozen),
      frozen.styleSampleBlock
    );
    assert.equal(
      pickFrozenStyleSampleBlock('chapter.refinement.repair', frozen),
      frozen.styleSampleBlock
    );
  });

  it('utility 阶段（inspect / plan / review）不注入文风样本', () => {
    assert.equal(pickFrozenStyleSampleBlock('chapter.refinement.inspect', frozen), '');
    assert.equal(pickFrozenStyleSampleBlock('chapter.refinement.plan', frozen), '');
    assert.equal(pickFrozenStyleSampleBlock('chapter.refinement.review', frozen), '');
  });

  it('无冻结材料或空块时返回空字符串', () => {
    assert.equal(pickFrozenStyleSampleBlock('chapter.refinement.rewrite', undefined), '');
    assert.equal(
      pickFrozenStyleSampleBlock('chapter.refinement.rewrite', { styleSampleBlock: '   ' }),
      ''
    );
  });
});

describe('讨论模板的角色卡证据滤除', () => {
  it('只有下一章讨论排除角色卡证据', () => {
    assert.equal(shouldExcludePersonaCardEvidence('next_chapter_discussion'), true);
    assert.equal(shouldExcludePersonaCardEvidence(' next_chapter_discussion '), true);
    assert.equal(shouldExcludePersonaCardEvidence('write.chapter'), false);
    assert.equal(shouldExcludePersonaCardEvidence('chapter.optimize.draft'), false);
  });

  it('命中角色卡的 chunk 被识别，其它文档类型不受影响', () => {
    const personaChunk = {
      id: 'c1',
      documentId: 'd1',
      content: '周鸣：祠堂守夜人',
      embedding: [],
      metadata: { doc_type: 'persona_card' },
    } as ChunkWithEmbedding;
    const otherChunk = {
      id: 'c2',
      documentId: 'd2',
      content: '河埠的船票',
      embedding: [],
      metadata: { docType: 'world_setting' },
    } as ChunkWithEmbedding;
    assert.equal(isPersonaCardChunk(personaChunk), true);
    assert.equal(isPersonaCardChunk(otherChunk), false);
  });

  it('排除角色卡后，向量证据不再包含角色卡内容', async () => {
    const chunks = [
      {
        id: 'c1',
        documentId: 'd1',
        content: '周鸣：祠堂守夜人',
        embedding: [],
        metadata: { doc_type: 'persona_card', docTitle: '周鸣' },
      },
      {
        id: 'c2',
        documentId: 'd2',
        content: '河埠的船票仍无人认领',
        embedding: [],
        metadata: { doc_type: 'world_setting', docTitle: '河埠' },
      },
    ] as ChunkWithEmbedding[];
    const vectorStore = {
      invalidateProject: () => undefined,
      retrieve: async () => chunks,
    };
    const reranker = { rerank: (_q: string, rows: ChunkWithEmbedding[]) => rows };

    const kept = await retrieveKnowledgeForDraft(
      vectorStore as never,
      reranker as never,
      'p1',
      '周鸣',
      {
        enrichFullDocuments: false,
        excludePersonaCardDocs: true,
      }
    );
    assert.ok(!kept.evidenceText.includes('祠堂守夜人'));
    assert.ok(kept.evidenceText.includes('河埠的船票仍无人认领'));
    assert.deepEqual(
      kept.chunks.map((chunk) => chunk.documentId),
      ['d2']
    );

    const all = await retrieveKnowledgeForDraft(
      vectorStore as never,
      reranker as never,
      'p1',
      '周鸣',
      {
        enrichFullDocuments: false,
      }
    );
    assert.ok(all.evidenceText.includes('祠堂守夜人'));
  });

  it('文档被改成角色卡后，即使旧索引的 chunk 元数据仍是普通文档也必须排除', async () => {
    const chunks = [
      {
        id: 'c1',
        documentId: 'd1',
        content: '周鸣：祠堂守夜人',
        embedding: [],
        // 旧索引还没刷新：类型仍是普通文档，只有权威标识能识别它是角色卡。
        metadata: { doc_type: 'world_setting', docTitle: '周鸣' },
      },
      {
        id: 'c2',
        documentId: 'd2',
        content: '河埠的船票仍无人认领',
        embedding: [],
        metadata: { doc_type: 'world_setting', docTitle: '河埠' },
      },
    ] as ChunkWithEmbedding[];
    const vectorStore = {
      invalidateProject: () => undefined,
      retrieve: async () => chunks,
    };
    const reranker = { rerank: (_q: string, rows: ChunkWithEmbedding[]) => rows };

    const kept = await retrieveKnowledgeForDraft(
      vectorStore as never,
      reranker as never,
      'p1',
      '周鸣',
      {
        enrichFullDocuments: false,
        excludePersonaCardDocs: true,
        excludePersonaCardDocumentIds: ['d1'],
      }
    );
    assert.ok(!kept.evidenceText.includes('祠堂守夜人'));
    assert.deepEqual(
      kept.chunks.map((chunk) => chunk.documentId),
      ['d2']
    );

    // 未下发权威标识时保持原有行为：按 chunk 元数据判断。
    const withoutIds = await retrieveKnowledgeForDraft(
      vectorStore as never,
      reranker as never,
      'p1',
      '周鸣',
      { enrichFullDocuments: false, excludePersonaCardDocs: true }
    );
    assert.ok(withoutIds.evidenceText.includes('祠堂守夜人'));
  });

  it('过滤已删除的旧普通索引，再给当前文档分配证据配额', async () => {
    const chunks: ChunkWithEmbedding[] = [
      {
        id: 'old-chunk',
        documentId: 'deleted-card',
        content: '已删除的守夜人档案',
        embedding: [],
        metadata: { doc_type: 'world_setting' },
      },
      {
        id: 'current-chunk',
        documentId: 'current-document',
        content: '仍存在的河埠船票记录',
        embedding: [],
        metadata: { doc_type: 'world_setting' },
      },
    ];
    const vectorStore = {
      invalidateProject: () => undefined,
      retrieve: async () => chunks,
    };
    const reranker = {
      rerank: (_query: string, rows: ChunkWithEmbedding[], topN: number) => rows.slice(0, topN),
    };
    const options = { topN: 1, enrichFullDocuments: false, excludePersonaCardDocs: true };

    const result = await retrieveKnowledgeForDraft(
      vectorStore as never,
      reranker as never,
      'p1',
      '守夜人',
      { ...options, currentDiscussionDocumentIds: new Set(['current-document']) }
    );
    assert.doesNotMatch(result.evidenceText, /已删除的守夜人档案/);
    assert.match(result.evidenceText, /仍存在的河埠船票记录/);
    assert.deepEqual(
      result.citations.map((citation) => citation.sourceId),
      ['current-document']
    );

    const noCurrentDocuments = await retrieveKnowledgeForDraft(
      vectorStore as never,
      reranker as never,
      'p1',
      '守夜人',
      { ...options, currentDiscussionDocumentIds: new Set() }
    );
    assert.equal(noCurrentDocuments.evidenceText, '');
    assert.deepEqual(noCurrentDocuments.citations, []);
  });
});
