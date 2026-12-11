import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildWritingStyleGuidePromptBlockWithSelection,
  sanitizeWritingStyleGuide,
  selectWritingStyleGuideEntriesForTask,
  type ProjectWritingStyleGuide,
  type WritingStyleGuideEntry,
} from '@aether-quill/config';
import { buildUserMessage } from './generation-prompt-assembler';

const entry = (overrides: Partial<WritingStyleGuideEntry>): WritingStyleGuideEntry => ({
  id: 'entry',
  text: '叙述保持近距离视角，句子偏短。',
  scope: 'book',
  source: 'manual',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const extracted = (overrides: Partial<WritingStyleGuideEntry> = {}): WritingStyleGuideEntry =>
  entry({
    id: 'char',
    scope: 'character',
    characterName: '林夏',
    source: 'extracted',
    evidence: {
      chapterNo: 3,
      chapterTitle: '雨夜',
      chapterUpdatedAt: '2026-01-02T00:00:00.000Z',
      contentHash: 'hash-3',
      quote: '“不行。”',
      startOffset: 0,
      endOffset: 5,
    },
    ...overrides,
  });

/** 复刻 main.ts `applyWritingStyleGuideToContext` 的组合路径，作为注入回归锚点。 */
function resolveInjectedGuide(input: { guide?: ProjectWritingStyleGuide; templateKey: string }): {
  block?: string;
  version?: number;
  ids: string[];
} {
  const guide = input.guide;
  if (!guide) {
    return { ids: [] };
  }
  const entries = selectWritingStyleGuideEntriesForTask({
    guide,
    templateKey: input.templateKey,
  });
  if (!entries.length) {
    return { ids: [] };
  }
  const selection = buildWritingStyleGuidePromptBlockWithSelection({ guide, entries });
  return selection
    ? {
        block: selection.block,
        version: guide.version,
        ids: selection.includedEntries.map((item) => item.id),
      }
    : { ids: [] };
}

describe('project writing style guide injection', () => {
  const guide = sanitizeWritingStyleGuide({
    version: 3,
    entries: [
      entry({ id: 'book' }),
      entry({ id: 'dialogue', scope: 'scene', sceneType: 'dialogue' }),
      extracted(),
      entry({ id: 'pov', scope: 'pov', pov: '第一人称' }),
    ],
  });

  it('injects every confirmed entry after the style sample block', () => {
    const { block, version, ids } = resolveInjectedGuide({
      guide,
      templateKey: 'chapter.optimize.draft',
    });
    assert.equal(version, 3);
    assert.deepEqual(ids, ['book', 'dialogue', 'char', 'pov']);
    assert.ok(block);

    const user = buildUserMessage(
      {
        systemPromptText: '',
        narrativeContext: '【大纲】主角赴宴',
        retrievedEvidence: 'chunk-1 宴会设定',
        styleSampleBlock: '【文风参照】\n<当前样本>',
        styleGuideBlock: block,
      },
      '请按人物口吻改写本章'
    );
    assert.match(
      user,
      /【检索证据】[\s\S]*【文风参照】[\s\S]*【项目文风指南 v3】[\s\S]*【任务输入】/
    );
    assert.match(user, /\[角色：林夏\]/);
  });

  it('injects the guide for chapter outline and writing tasks', () => {
    for (const templateKey of [
      'write.chapter',
      'write.chapter.outline',
      'chapter.optimize.loop.draft',
      'chapter.optimize.workbench-fix-span',
      'chapter.optimize.ai-review-fix',
      'chapter.refinement.rewrite',
      'chapter.refinement.repair',
    ]) {
      const { ids } = resolveInjectedGuide({ guide, templateKey });
      assert.equal(ids.length, 4, `${templateKey} should receive the guide`);
    }
  });

  it('never injects for tool or extraction tasks', () => {
    for (const templateKey of [
      'chapter.optimize.plan',
      'chapter.refinement.inspect',
      'chapter.refinement.plan',
      'chapter.refinement.review',
      'chapter.writing-style.extract',
    ]) {
      const { block, ids } = resolveInjectedGuide({ guide, templateKey });
      assert.equal(block, undefined, `${templateKey} should not receive the guide`);
      assert.equal(ids.length, 0);
    }
  });

  it('keeps the guide alongside frozen reference materials', () => {
    const { block } = resolveInjectedGuide({
      guide,
      templateKey: 'chapter.optimize.draft',
    });
    const user = buildUserMessage(
      {
        systemPromptText: '',
        narrativeContext: 'ignored',
        styleGuideBlock: block,
        frozenReferenceMaterials: {
          personaText: '冻结人物',
          knowledgeText: '冻结知识',
          styleSampleBlock: '【文风参照】\n冻结样本',
        },
      },
      '请改写本章'
    );
    assert.match(user, /项目文风指南/);
    assert.match(user, /冻结样本/);
  });

  it('sanitizes incoming guide snapshots before injection', () => {
    const sanitized = sanitizeWritingStyleGuide({
      version: 1,
      entries: [extracted({ evidence: undefined }), entry({ id: 'manual' })],
    });
    assert.deepEqual(
      sanitized.entries.map((item) => item.id),
      ['manual']
    );
  });
});
