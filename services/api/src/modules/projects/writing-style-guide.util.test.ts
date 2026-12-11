import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertWritingStyleGuideExtractRequest,
  buildWritingStyleGuideExtractUserPrompt,
  parseWritingStyleGuideSuggestions,
  type WritingStyleGuideChapterSnapshot,
} from './writing-style-guide.util';
import type { ProjectWritingStyleGuide } from '@aether-quill/config';

const chapter = (overrides: Partial<WritingStyleGuideChapterSnapshot> = {}) => ({
  chapterNo: 1,
  title: '雨夜',
  content: '第一段叙述。\n\n第二段有“不行。”和“不行。”两句。\n第三段收束。',
  contentHash: 'hash-1',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...overrides,
});

const guide: ProjectWritingStyleGuide = {
  version: 2,
  updatedAt: '2026-01-01T00:00:00.000Z',
  entries: [
    {
      id: 'entry-1',
      text: '叙述保持近距离视角。',
      scope: 'book',
      source: 'manual',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
};

function suggestion(overrides: Record<string, unknown> = {}) {
  return {
    action: 'add',
    text: '争执时用短句推进。',
    scope: 'character',
    characterName: '林夏',
    reason: '该角色在冲突中句长明显变短。',
    confidence: 'high',
    evidence: {
      chapterNo: 1,
      paragraph: 3,
      quote: '第三段收束。',
      observation: '收束句短而克制。',
    },
    ...overrides,
  };
}

test('extract request accepts one to three unique chapter numbers', () => {
  assert.deepEqual(assertWritingStyleGuideExtractRequest({ chapterNos: [1, 3] }), {
    chapterNos: [1, 3],
    expectedVersions: new Map(),
  });
  assert.throws(() => assertWritingStyleGuideExtractRequest({ chapterNos: [] }));
  assert.throws(() => assertWritingStyleGuideExtractRequest({ chapterNos: [1, 1] }));
  assert.throws(() => assertWritingStyleGuideExtractRequest({ chapterNos: [1, 2, 3, 4] }));
  assert.throws(() => assertWritingStyleGuideExtractRequest({ chapterNos: [0] }));
  assert.throws(() => assertWritingStyleGuideExtractRequest(null));
});

test('extract request records selected chapter versions for change detection', () => {
  const parsed = assertWritingStyleGuideExtractRequest({
    chapterNos: [1, 2],
    chapterVersions: [
      { chapterNo: 2, contentHash: 'hash-2', updatedAt: '2026-01-02T00:00:00.000Z' },
      { chapterNo: 1, contentHash: 'hash-1' },
    ],
  });
  assert.deepEqual(parsed.chapterNos, [1, 2]);
  assert.deepEqual(parsed.expectedVersions.get(1), { contentHash: 'hash-1' });
  assert.deepEqual(parsed.expectedVersions.get(2), {
    contentHash: 'hash-2',
    updatedAt: '2026-01-02T00:00:00.000Z',
  });

  assert.throws(
    () => assertWritingStyleGuideExtractRequest({ chapterNos: [1], chapterVersions: 'bad' }),
    /chapterVersions 必须是数组/
  );
  assert.throws(
    () =>
      assertWritingStyleGuideExtractRequest({
        chapterNos: [1],
        chapterVersions: [{ chapterNo: 2 }],
      }),
    /未选择的章节/
  );
  assert.throws(
    () =>
      assertWritingStyleGuideExtractRequest({
        chapterNos: [1],
        chapterVersions: [{ chapterNo: 1 }, { chapterNo: 1, contentHash: 'x' }],
      }),
    /章节版本重复/
  );
});

test('extract prompt numbers paragraphs and lists the current guide', () => {
  const prompt = buildWritingStyleGuideExtractUserPrompt({ chapters: [chapter()], guide });
  assert.match(prompt, /【当前指南 v2】/);
  assert.match(prompt, /entryId=entry-1/);
  assert.match(prompt, /【章节原文】第1章「雨夜」/);
  assert.match(prompt, /\[1\] 第一段叙述。/);
  assert.match(prompt, /\[2\] 第二段有/);
  assert.match(prompt, /contentHash=hash-1/);
});

test('parse accepts verified evidence and keeps the chapter snapshot', () => {
  const result = parseWritingStyleGuideSuggestions(
    JSON.stringify({ suggestions: [suggestion()] }),
    { chapters: [chapter()], guide }
  );
  assert.equal(result.unverified.length, 0);
  const [item] = result.suggestions;
  assert.ok(item);
  assert.equal(item.scope, 'character');
  assert.equal(item.evidence.chapterTitle, '雨夜');
  assert.equal(item.evidence.contentHash, 'hash-1');
  assert.equal(item.evidence.quote, '第三段收束。');
  assert.ok(item.evidence.startOffset >= 0);
  assert.equal(
    chapter().content.slice(item.evidence.startOffset, item.evidence.endOffset),
    '第三段收束。'
  );
});

test('parse converts exact additions to evidence and prevents merging different scopes', () => {
  const result = parseWritingStyleGuideSuggestions(
    {
      suggestions: [
        suggestion({ text: guide.entries[0]!.text, scope: 'book' }),
        suggestion({ action: 'merge', baseEntryId: 'entry-1' }),
        suggestion({ action: 'merge', baseEntryId: 'entry-1', scope: 'book' }),
      ],
    },
    { chapters: [chapter()], guide }
  );
  assert.deepEqual(
    result.suggestions.map((entry) => entry.action),
    ['evidence', 'merge']
  );
  assert.ok(result.suggestions.every((entry) => entry.baseEntryId === 'entry-1'));
  assert.match(result.unverified[0]?.reason ?? '', /适用范围不同/);
  const repeated = parseWritingStyleGuideSuggestions(
    { suggestions: [suggestion({ text: guide.entries[0]!.text, scope: 'book' })] },
    {
      chapters: [chapter()],
      guide: {
        ...guide,
        entries: [{ ...guide.entries[0]!, evidence: result.suggestions[0]!.evidence }],
      },
    }
  );
  assert.equal(repeated.suggestions.length, 0);
});

test('parse marks a quote in the wrong paragraph as unverified', () => {
  const result = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ evidence: { chapterNo: 1, paragraph: 1, quote: '不行。' } })],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(result.suggestions.length, 0);
  assert.equal(result.unverified.length, 1);
  assert.match(result.unverified[0]!.reason, /第 1 段/);
});

test('parse disambiguates repeated quotes with before/after context', () => {
  const result = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [
        suggestion({
          evidence: { chapterNo: 1, paragraph: 2, quote: '不行。' },
          before: '和“',
          after: '”两句',
        }),
      ],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(result.unverified.length, 0);
  assert.equal(result.suggestions.length, 1);
});

test('parse rejects repeated quotes that cannot be uniquely located', () => {
  const result = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ evidence: { chapterNo: 1, paragraph: 2, quote: '不行。' } })],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(result.suggestions.length, 0);
  assert.match(result.unverified[0]!.reason, /无法唯一定位/);
});

test('parse rejects quotes outside the selected chapters and unknown replace targets', () => {
  const outside = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ evidence: { chapterNo: 9, paragraph: 1, quote: '不存在' } })],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(outside.suggestions.length, 0);
  assert.match(outside.unverified[0]!.reason, /不在本轮选择中/);

  const replace = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ action: 'replace', baseEntryId: 'missing' })],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(replace.suggestions.length, 0);
  assert.match(replace.unverified[0]!.reason, /未引用现有指南条目/);
});

test('parse keeps replace targets that exist in the current guide', () => {
  const result = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ action: 'replace', baseEntryId: 'entry-1' })],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(result.unverified.length, 0);
  assert.equal(result.suggestions[0]?.baseEntryId, 'entry-1');
});

test('parse rejects scene and character scopes without their required fields', () => {
  const missingScene = parseWritingStyleGuideSuggestions(
    JSON.stringify({ suggestions: [suggestion({ scope: 'scene', sceneType: undefined })] }),
    { chapters: [chapter()], guide }
  );
  assert.equal(missingScene.suggestions.length, 0);
  assert.match(missingScene.unverified[0]!.reason, /场景类型/);

  const missingCharacter = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ characterName: undefined, characterId: undefined })],
    }),
    { chapters: [chapter()], guide }
  );
  assert.equal(missingCharacter.suggestions.length, 0);
  assert.match(missingCharacter.unverified[0]!.reason, /绑定角色/);

  const missingReason = parseWritingStyleGuideSuggestions(
    JSON.stringify({ suggestions: [suggestion({ reason: '   ' })] }),
    { chapters: [chapter()], guide }
  );
  assert.equal(missingReason.suggestions.length, 0);
  assert.match(missingReason.unverified[0]!.reason, /观察理由/);
});

test('parse tolerates fenced JSON and empty suggestion lists', () => {
  const fenced = parseWritingStyleGuideSuggestions('```json\n{"suggestions":[]}\n```', {
    chapters: [chapter()],
    guide,
  });
  assert.equal(fenced.suggestions.length, 0);
  assert.equal(fenced.unverified.length, 0);
  assert.equal(fenced.payloadValid, true);

  const broken = parseWritingStyleGuideSuggestions('not json at all', {
    chapters: [chapter()],
    guide,
  });
  assert.deepEqual(broken, {
    suggestions: [],
    unverified: [],
    discarded: 0,
    payloadValid: false,
  });

  const wrongShape = parseWritingStyleGuideSuggestions('{"suggestions":"nope"}', {
    chapters: [chapter()],
    guide,
  });
  assert.equal(wrongShape.payloadValid, false);
});

test('parse rejects invented character ids and resolves known ids to names', () => {
  const invented = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ characterName: undefined, characterId: 'ghost-1' })],
    }),
    { chapters: [chapter()], guide, knownCharacters: [{ id: 'persona-1', name: '林夏' }] }
  );
  assert.equal(invented.suggestions.length, 0);
  assert.match(invented.unverified[0]!.reason, /未知角色 id/);

  const known = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ characterName: undefined, characterId: 'persona-1' })],
    }),
    { chapters: [chapter()], guide, knownCharacters: [{ id: 'persona-1', name: '林夏' }] }
  );
  assert.equal(known.unverified.length, 0);
  assert.equal(known.suggestions[0]?.characterId, 'persona-1');
  assert.equal(known.suggestions[0]?.characterName, '林夏');
});

test('parse counts overlapping quote occurrences and still disambiguates by context', () => {
  const overlapping = chapter({ content: '第一段。\n\n啊啊啊。' });
  const ambiguous = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [suggestion({ evidence: { chapterNo: 1, paragraph: 2, quote: '啊啊' } })],
    }),
    { chapters: [overlapping], guide }
  );
  assert.equal(ambiguous.suggestions.length, 0);
  assert.match(ambiguous.unverified[0]!.reason, /无法唯一定位/);

  const disambiguated = parseWritingStyleGuideSuggestions(
    JSON.stringify({
      suggestions: [
        suggestion({
          evidence: { chapterNo: 1, paragraph: 2, quote: '啊啊' },
          after: '啊。',
        }),
      ],
    }),
    { chapters: [overlapping], guide }
  );
  assert.equal(disambiguated.unverified.length, 0);
  assert.equal(disambiguated.suggestions.length, 1);
  const [item] = disambiguated.suggestions;
  assert.ok(item);
  assert.equal(
    overlapping.content.slice(item.evidence.startOffset, item.evidence.endOffset),
    '啊啊'
  );
});
