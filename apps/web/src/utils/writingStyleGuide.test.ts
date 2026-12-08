import assert from 'node:assert/strict';
import test from 'node:test';
import type { WritingStyleGuideEntry, WritingStyleGuideSuggestion } from '../services/api';
import {
  buildReviewRuleFromEntry,
  evidenceFreshness,
  findReviewRuleForEntry,
  mergeGuideDrafts,
  normalizeGuideScopeFields,
  reviewRuleIdForEntry,
  scopeLabel,
  suggestionToDraft,
  toggleExtractChapter,
  validateGuideEntries,
} from './writingStyleGuide';

const baseEntry = (overrides: Partial<WritingStyleGuideEntry> = {}): WritingStyleGuideEntry => ({
  id: 'entry-1',
  text: '叙述保持近距离视角。',
  scope: 'book',
  source: 'manual',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const suggestion = (
  overrides: Partial<WritingStyleGuideSuggestion> = {}
): WritingStyleGuideSuggestion => ({
  suggestionId: 'suggestion-1',
  action: 'add',
  text: '争执时用短句。',
  scope: 'character',
  characterName: '林夏',
  reason: '冲突段句长变短。',
  confidence: 'high',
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

test('suggestion drafts stay unaccepted until the author confirms', () => {
  const draft = suggestionToDraft(suggestion());
  assert.equal(draft.accepted, false);
  assert.equal(draft.source, 'extracted');
  assert.equal(draft.evidence?.contentHash, 'hash-3');
  assert.equal(draft.characterName, '林夏');
});

test('merge keeps existing entries unless a replace draft is accepted', () => {
  const base = [baseEntry(), baseEntry({ id: 'entry-2', text: '保持短句。' })];

  const addOnly = mergeGuideDrafts(base, [{ ...suggestionToDraft(suggestion()), accepted: true }]);
  assert.deepEqual(addOnly.map((entry) => entry.id).slice(0, 2), ['entry-1', 'entry-2']);
  assert.equal(addOnly.length, 3);

  const replaceDraft = {
    ...suggestionToDraft(suggestion({ action: 'replace', baseEntryId: 'entry-2' })),
    text: '冲突时只用短句。',
    accepted: true,
  };
  const replaced = mergeGuideDrafts(base, [replaceDraft]);
  assert.deepEqual(
    replaced.map((entry) => entry.id),
    ['entry-1', 'entry-2']
  );
  assert.equal(replaced[1]?.text, '冲突时只用短句。');
  assert.equal(replaced[1]?.createdAt, base[1]?.createdAt);
});

test('replace keeps the original evidence as additional sources', () => {
  const legacy = {
    ...suggestion().evidence,
    chapterNo: 1,
    chapterTitle: '旧章',
    contentHash: 'hash-1',
    quote: '旧引文',
    startOffset: 0,
    endOffset: 3,
  };
  const extra = { ...legacy, chapterNo: 2, contentHash: 'hash-2', startOffset: 4, endOffset: 7 };
  const base = [baseEntry({ evidence: legacy, additionalEvidence: [extra] })];
  const draft = {
    ...suggestionToDraft(suggestion({ action: 'replace', baseEntryId: 'entry-1' })),
    accepted: true,
  };
  const [replaced] = mergeGuideDrafts(base, [draft]);
  assert.equal(replaced?.id, 'entry-1');
  assert.equal(replaced?.text, draft.text);
  assert.equal(replaced?.evidence?.quote, draft.evidence.quote);
  assert.deepEqual(
    replaced?.additionalEvidence?.map((item) => item.chapterNo),
    [1, 2]
  );
});

test('discarded replace drafts leave the original entry untouched', () => {
  const base = [baseEntry()];
  const merged = mergeGuideDrafts(base, [
    {
      ...suggestionToDraft(suggestion({ action: 'replace', baseEntryId: 'entry-1' })),
      accepted: false,
    },
  ]);
  assert.deepEqual(merged, base);
});

test('evidence and merge keep the existing rule identity and both sources', () => {
  const previous = { ...suggestion().evidence, chapterNo: 1, contentHash: 'hash-1' };
  const original = baseEntry({ evidence: previous });
  const draft = {
    ...suggestionToDraft(
      suggestion({ action: 'evidence', baseEntryId: original.id, scope: 'book' })
    ),
    accepted: true,
  };
  const [withEvidence] = mergeGuideDrafts([original], [draft, draft]);
  assert.equal(withEvidence?.id, original.id);
  assert.equal(withEvidence?.text, original.text);
  assert.deepEqual(withEvidence?.evidence, previous);
  assert.deepEqual(withEvidence?.additionalEvidence, [draft.evidence]);
  const merged = mergeGuideDrafts(
    [withEvidence!],
    [{ ...draft, action: 'merge', exception: '回忆段可拉开距离。' }]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.id, original.id);
  assert.equal(merged[0]?.text, draft.text);
  assert.equal(merged[0]?.exception, '回忆段可拉开距离。');
  assert.deepEqual(merged[0]?.additionalEvidence, [draft.evidence]);
});

test('replace that matches another entry keeps both ids so review rules stay linked', () => {
  const kept = baseEntry({ id: 'entry-a', text: '保持近距离视角。' });
  const replaced = baseEntry({ id: 'entry-b', text: '旧写法。' });
  const draft = {
    ...suggestionToDraft(suggestion({ action: 'replace', baseEntryId: 'entry-b', scope: 'book' })),
    text: '保持近距离视角。',
    accepted: true,
  };
  const merged = mergeGuideDrafts([kept, replaced], [draft]);
  assert.deepEqual(
    merged.map((item) => item.id),
    ['entry-a', 'entry-b']
  );
  // 两条 id 都还在，原先加入的验收规则才能继续定位到条目
  const rules = merged.map((item) => buildReviewRuleFromEntry(item));
  assert.ok(findReviewRuleForEntry(rules, 'entry-a'));
  assert.ok(findReviewRuleForEntry(rules, 'entry-b'));
  assert.deepEqual(merged[0]?.evidence, undefined);
  assert.equal(merged[1]?.evidence?.quote, draft.evidence.quote);
});

test('identical additions keep one entry and accumulate distinct sources', () => {
  const first = suggestion();
  const second = suggestion({ evidence: { ...first.evidence, chapterNo: 4 } });
  const merged = mergeGuideDrafts(
    [],
    [first, second].map((item) => ({ ...suggestionToDraft(item), accepted: true }))
  );
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]?.additionalEvidence, [second.evidence]);
});

test('scope changes clear fields that no longer apply', () => {
  assert.deepEqual(
    normalizeGuideScopeFields({ scope: 'book', sceneType: 'dialogue', pov: '第一人称' }),
    { scope: 'book' }
  );
  assert.deepEqual(
    normalizeGuideScopeFields({ scope: 'scene', sceneType: 'dialogue', pov: '第一人称' }),
    { scope: 'scene', sceneType: 'dialogue' }
  );
  assert.deepEqual(normalizeGuideScopeFields({ scope: 'character', characterName: '  林夏 ' }), {
    scope: 'character',
    characterName: '林夏',
  });
});

test('validation blocks incomplete scoped entries and missing evidence', () => {
  assert.equal(validateGuideEntries([baseEntry()]), '');
  assert.match(validateGuideEntries([baseEntry({ text: '  ' })]), /不能为空/);
  assert.match(validateGuideEntries([baseEntry({ scope: 'scene' })]), /场景类型/);
  assert.match(validateGuideEntries([baseEntry({ scope: 'pov' })]), /叙述视角/);
  assert.match(validateGuideEntries([baseEntry({ scope: 'character' })]), /绑定角色/);
  assert.match(
    validateGuideEntries([baseEntry({ source: 'extracted', evidence: undefined })]),
    /来源证据/
  );
});

test('validation caps confirmed entries at twenty', () => {
  const entries = Array.from({ length: 21 }, (_, index) => baseEntry({ id: `e${index + 1}` }));
  assert.equal(validateGuideEntries(entries.slice(0, 20)), '');
  assert.match(validateGuideEntries(entries), /最多 20 条/);
});

test('evidence freshness prefers the content hash when both sides have it', () => {
  const evidence = suggestion().evidence;
  assert.equal(evidenceFreshness(evidence, { updatedAt: evidence.chapterUpdatedAt }), 'current');
  assert.equal(evidenceFreshness(evidence, { updatedAt: '2026-02-01T00:00:00.000Z' }), 'stale');
  assert.equal(evidenceFreshness(evidence, undefined), 'missing');
  assert.equal(
    evidenceFreshness(evidence, {
      updatedAt: '2026-02-01T00:00:00.000Z',
      contentHash: evidence.contentHash,
    }),
    'current'
  );
  assert.equal(
    evidenceFreshness(evidence, {
      updatedAt: evidence.chapterUpdatedAt,
      contentHash: 'hash-other',
    }),
    'stale'
  );
});

test('scope labels describe the confirmed scope', () => {
  assert.equal(scopeLabel(baseEntry()), '全书');
  assert.equal(scopeLabel(baseEntry({ scope: 'scene', sceneType: 'dialogue' })), '场景：对白戏');
  assert.equal(scopeLabel(baseEntry({ scope: 'pov', pov: '第一人称' })), '视角：第一人称');
  assert.equal(scopeLabel(baseEntry({ scope: 'character', characterName: '林夏' })), '角色：林夏');
});

test('review rule prefill carries the exception and reuses a stable id', () => {
  const entry = baseEntry({ exception: '战斗场景可拉长句' });
  const rule = buildReviewRuleFromEntry(entry);
  assert.equal(rule.id, 'rule-guide-entry-1');
  assert.match(rule.text, /叙述保持近距离视角/);
  assert.match(rule.text, /例外：战斗场景可拉长句/);
  assert.equal(findReviewRuleForEntry([rule], entry.id)?.id, 'rule-guide-entry-1');
  assert.equal(findReviewRuleForEntry([], entry.id), undefined);
});

test('review rule ids stay within the rule id limit for long entry ids', () => {
  const entryId = `entry-${'a'.repeat(54)}`;
  const ruleId = reviewRuleIdForEntry(entryId);
  assert.ok(ruleId.length <= 64);
  assert.equal(ruleId, reviewRuleIdForEntry(entryId));
  assert.notEqual(ruleId, reviewRuleIdForEntry(`${entryId}b`));
  assert.equal(
    findReviewRuleForEntry([{ id: ruleId, text: 'x', enabled: true }], entryId)?.id,
    ruleId
  );
});

test('chapter selection caps at three saved chapters', () => {
  assert.deepEqual(toggleExtractChapter([], 1), [1]);
  assert.deepEqual(toggleExtractChapter([1, 2, 3], 4), [1, 2, 3]);
  assert.deepEqual(toggleExtractChapter([1, 2], 1), [2]);
});
