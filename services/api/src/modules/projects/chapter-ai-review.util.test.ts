import assert from 'node:assert/strict';
import test from 'node:test';
import { computeChapterReviewRulesVersion } from '@aether-quill/config';
import {
  applyChapterAiReviewFixes,
  assertChapterAiReviewFixRequest,
  assertChapterAiReviewRequest,
  buildChapterAiReviewFixUserPrompt,
  buildChapterAiReviewUserPrompt,
  hasChapterAiReviewPayload,
  parseChapterAiReviewFindings,
  parseChapterAiReviewFixResult,
  splitChapterReviewParagraphs,
  validateChapterAiReviewFixSelections,
} from './chapter-ai-review.util';

const rules = [
  { id: 'dash', text: '紧张场面不要连续使用破折号', enabled: true },
  { id: 'metaphor', text: '不要重复解释同一个比喻', enabled: true },
  { id: 'off', text: '停用规则', enabled: false },
];

function json(value: unknown) {
  return JSON.stringify(value);
}

test('splitChapterReviewParagraphs keeps UTF-16 offsets and skips blank lines', () => {
  const draft = '第一段。\n\n第二段有字。\n';
  const paragraphs = splitChapterReviewParagraphs(draft);
  assert.deepEqual(
    paragraphs.map((item) => ({ index: item.index, text: item.text })),
    [
      { index: 1, text: '第一段。' },
      { index: 2, text: '第二段有字。' },
    ]
  );
  assert.equal(draft.slice(paragraphs[1]!.startOffset, paragraphs[1]!.endOffset), '第二段有字。');
});

test('buildChapterAiReviewUserPrompt numbers paragraphs and lists enabled rules', () => {
  const prompt = buildChapterAiReviewUserPrompt({
    chapterNo: 7,
    title: '雨夜',
    draftText: '他推门。\n她回头。',
    rules: [rules[0]!, rules[2]!],
    appearingCharacters: ['林砚'],
  });
  assert.match(prompt, /第7章「雨夜」/);
  assert.match(prompt, /ruleId=dash/);
  assert.match(prompt, /紧张场面不要连续使用破折号/);
  assert.match(prompt, /\[1\] 他推门。/);
  assert.match(prompt, /\[2\] 她回头。/);
  assert.match(prompt, /林砚/);
  assert.doesNotMatch(prompt, /停用规则/);
});

test('parseChapterAiReviewFindings locates unique quotes with absolute offsets', () => {
  const draft = '雨停在檐下。\n他——转身，没有回头。';
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        {
          ruleId: 'dash',
          paragraph: 2,
          quote: '他——转身',
          reason: '紧张处滥用破折号',
          instruction: '改成「他猛地转身」',
          confidence: 'high',
        },
      ],
    }),
    { draftText: draft, rules }
  );

  assert.equal(result.findings.length, 1);
  const finding = result.findings[0]!;
  assert.equal(finding.startOffset, draft.indexOf('他——转身'));
  assert.equal(draft.slice(finding.startOffset, finding.endOffset), '他——转身');
  assert.equal(finding.ruleSignature.startsWith('v1:'), true);
  assert.equal(finding.confidence, 'high');
  assert.match(finding.beforeContext, /雨停在檐下/);
});

test('parseChapterAiReviewFindings uses paragraph index to disambiguate repeated quotes', () => {
  const draft = '他笑了。\n风很大。\n他笑了。';
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        {
          ruleId: 'metaphor',
          paragraph: 3,
          quote: '他笑了。',
          reason: '重复解释',
          instruction: '删掉第二次解释',
          confidence: 'high',
        },
      ],
    }),
    { draftText: draft, rules }
  );
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.startOffset, draft.lastIndexOf('他笑了。'));
});

test('parseChapterAiReviewFindings uses before/after context when paragraph is missing', () => {
  const draft = '甲说：好。\n乙说：走。\n甲说：好。';
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        {
          ruleId: 'metaphor',
          quote: '甲说：好。',
          before: '乙说：走。\n',
          after: '',
          reason: '重复',
          instruction: '合并',
          confidence: 'high',
        },
      ],
    }),
    { draftText: draft, rules }
  );
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.startOffset, draft.lastIndexOf('甲说：好。'));
});

test('parseChapterAiReviewFindings counts unusable entries as discarded', () => {
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        { ruleId: 'dash', paragraph: 1, reason: '缺少原句' },
        { ruleId: 'unknown', quote: '他笑了。', reason: '未知规则' },
      ],
    }),
    { draftText: '他笑了。', rules }
  );
  assert.equal(result.findings.length, 0);
  assert.equal(result.unverified.length, 0);
  assert.equal(result.discarded, 2);
});

test('parseChapterAiReviewFindings treats conflicting paragraph and context as unverified', () => {
  const draft = '他笑了。\n风很大。\n他笑了。';
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        {
          ruleId: 'metaphor',
          paragraph: 3,
          quote: '他笑了。',
          after: '风很大。',
          reason: '重复',
          instruction: '合并',
          confidence: 'high',
        },
      ],
    }),
    { draftText: draft, rules }
  );
  assert.equal(result.findings.length, 0);
  assert.equal(result.unverified.length, 1);
  assert.match(result.unverified[0]!.reason, /无法在当前工作稿中唯一定位/);
});

test('parseChapterAiReviewFindings sends ambiguous or low-confidence items to unverified', () => {
  const draft = '他笑了。\n他笑了。';
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        {
          ruleId: 'metaphor',
          quote: '他笑了。',
          reason: '重复',
          instruction: '删一处',
          confidence: 'high',
        },
        {
          ruleId: 'dash',
          paragraph: 1,
          quote: '他笑了。',
          reason: '疑似',
          confidence: 'low',
        },
      ],
    }),
    { draftText: draft, rules }
  );
  assert.equal(result.findings.length, 0);
  assert.equal(result.unverified.length, 2);
  assert.match(result.unverified[0]!.reason, /无法在当前工作稿中唯一定位/);
  assert.equal(result.unverified[1]!.reason, '疑似');
});

test('parseChapterAiReviewFindings drops unknown or disabled rules and dedupes', () => {
  const draft = '他——转身。';
  const result = parseChapterAiReviewFindings(
    json({
      findings: [
        {
          ruleId: 'off',
          paragraph: 1,
          quote: '他——转身',
          reason: '停用',
          instruction: '改',
          confidence: 'high',
        },
        {
          ruleId: 'unknown',
          paragraph: 1,
          quote: '他——转身',
          reason: '未知',
          instruction: '改',
          confidence: 'high',
        },
        {
          ruleId: 'dash',
          paragraph: 1,
          quote: '他——转身',
          reason: '命中',
          instruction: '改',
          confidence: 'high',
        },
        {
          ruleId: 'dash',
          paragraph: 1,
          quote: '他——转身',
          reason: '重复命中',
          instruction: '改',
          confidence: 'high',
        },
      ],
    }),
    { draftText: draft, rules }
  );
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.reason, '命中');
});

test('parseChapterAiReviewFindings accepts fenced JSON and sorts by position', () => {
  const draft = '第一句。\n第二句破折号——出现。';
  const raw = [
    '```json',
    json({
      findings: [
        {
          ruleId: 'dash',
          paragraph: 2,
          quote: '破折号——',
          reason: '位置靠后',
          instruction: '改',
          confidence: 'high',
        },
      ],
    }),
    '```',
  ].join('\n');
  const result = parseChapterAiReviewFindings(raw, { draftText: draft, rules });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.findingId, 'f1');
});

test('assertChapterAiReviewRequest rejects empty draft and normalizes characters', () => {
  assert.throws(() => assertChapterAiReviewRequest({ draftText: '   ' }), /工作稿不能为空/);
  const request = assertChapterAiReviewRequest({
    draftText: '正文',
    appearingCharacters: [' 林砚 ', '', 3],
  });
  assert.deepEqual(request.appearingCharacters, ['林砚']);
});

test('hasChapterAiReviewPayload distinguishes empty findings from invalid output', () => {
  assert.equal(hasChapterAiReviewPayload('{"findings":[]}'), true);
  assert.equal(hasChapterAiReviewPayload('```json\n{"findings":[]}\n```'), true);
  assert.equal(hasChapterAiReviewPayload('这不是 JSON'), false);
  assert.equal(hasChapterAiReviewPayload('{"items":[]}'), false);
  assert.equal(hasChapterAiReviewPayload(''), false);
});

const FIX_DRAFT = '他推开门。\n门缝里透出一点光，他没有回头。';
const FIX_VERSION = computeChapterReviewRulesVersion(rules);

function selection(start: number, end: number, findingId = 'f1') {
  return {
    findingId,
    ruleId: 'dash',
    quote: FIX_DRAFT.slice(start, end),
    startOffset: start,
    endOffset: end,
  };
}

test('assertChapterAiReviewFixRequest rejects missing version, empty selection and bad ranges', () => {
  assert.throws(
    () => assertChapterAiReviewFixRequest({ draftText: FIX_DRAFT, rulesVersion: '', items: [] }),
    /缺少规则版本/
  );
  assert.throws(
    () => assertChapterAiReviewFixRequest({ draftText: FIX_DRAFT, rulesVersion: FIX_VERSION }),
    /请先勾选/
  );
  assert.throws(
    () =>
      assertChapterAiReviewFixRequest({
        draftText: FIX_DRAFT,
        rulesVersion: FIX_VERSION,
        items: [selection(5, 5)],
      }),
    /修复选区无效/
  );
});

test('validateChapterAiReviewFixSelections rejects stale rules, disabled rules, mismatched quotes and overlap', () => {
  const draft = FIX_DRAFT;
  const request = assertChapterAiReviewFixRequest({
    draftText: draft,
    rulesVersion: FIX_VERSION,
    items: [selection(1, 5)],
  });
  assert.equal(validateChapterAiReviewFixSelections({ request, rules }), null);

  const stale = assertChapterAiReviewFixRequest({
    draftText: draft,
    rulesVersion: 'r1:stale',
    items: [selection(1, 5)],
  });
  assert.match(validateChapterAiReviewFixSelections({ request: stale, rules }) ?? '', /规则已更新/);

  const disabled = assertChapterAiReviewFixRequest({
    draftText: draft,
    rulesVersion: FIX_VERSION,
    items: [{ ...selection(1, 5), ruleId: 'off' }],
  });
  assert.match(
    validateChapterAiReviewFixSelections({ request: disabled, rules }) ?? '',
    /停用或删除/
  );

  const mismatched = assertChapterAiReviewFixRequest({
    draftText: draft,
    rulesVersion: FIX_VERSION,
    items: [{ ...selection(1, 5), quote: '不存在的原文' }],
  });
  assert.match(
    validateChapterAiReviewFixSelections({ request: mismatched, rules }) ?? '',
    /不一致/
  );

  const overlapping = assertChapterAiReviewFixRequest({
    draftText: draft,
    rulesVersion: FIX_VERSION,
    items: [selection(1, 6, 'f1'), selection(4, 9, 'f2')],
  });
  assert.match(validateChapterAiReviewFixSelections({ request: overlapping, rules }) ?? '', /重叠/);
});

test('buildChapterAiReviewFixUserPrompt carries only selected items with read-only context', () => {
  const draft = FIX_DRAFT;
  const start = draft.indexOf('门缝');
  const prompt = buildChapterAiReviewFixUserPrompt({
    chapterNo: 3,
    title: '雨夜',
    draftText: draft,
    rules,
    items: [{ ...selection(start, start + 4), reason: '比喻重复', instruction: '删去' }],
  });
  assert.match(prompt, /第3章「雨夜」/);
  assert.match(prompt, /findingId=f1/);
  assert.match(prompt, /比喻重复/);
  assert.match(prompt, /前文（只读）：他推开门。/);
  assert.match(prompt, /ruleId=dash/);
  assert.doesNotMatch(prompt, /停用规则/);
});

test('parseChapterAiReviewFixResult rejects missing, extra, duplicate or non-JSON items', () => {
  const items = [selection(1, 5, 'f1'), selection(7, 9, 'f2')];
  assert.deepEqual(parseChapterAiReviewFixResult('这不是 JSON', items), {
    ok: false,
    message: '修复未完成：模型未返回合法的修复结果，请重试',
  });
  assert.equal(parseChapterAiReviewFixResult(json({ fixes: [] }), items).ok, false);
  assert.equal(
    parseChapterAiReviewFixResult(json({ fixes: [{ findingId: 'f1', replacement: '改' }] }), items)
      .ok,
    false
  );
  assert.equal(
    parseChapterAiReviewFixResult(
      json({
        fixes: [
          { findingId: 'f1', replacement: '改' },
          { findingId: 'f2', replacement: '改' },
          { findingId: 'f3', replacement: '改' },
        ],
      }),
      items
    ).ok,
    false
  );
  assert.equal(
    parseChapterAiReviewFixResult(
      json({
        fixes: [
          { findingId: 'f1', replacement: '改' },
          { findingId: 'f1', replacement: '再改' },
        ],
      }),
      items
    ).ok,
    false
  );
});

test('parseChapterAiReviewFixResult accepts empty replacement for deletion', () => {
  const items = [selection(1, 5, 'f1')];
  const parsed = parseChapterAiReviewFixResult(
    json({ fixes: [{ findingId: 'f1', replacement: '' }] }),
    items
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.replacements.get('f1'), '');
  }
});

test('applyChapterAiReviewFixes replaces back to front and keeps the rest byte-for-byte', () => {
  const draft = '甲——乙。\n丙——丁。\n戊。';
  const first = selection(draft.indexOf('甲——乙'), draft.indexOf('甲——乙') + 4, 'f1');
  const second = selection(draft.indexOf('丙——丁'), draft.indexOf('丙——丁') + 4, 'f2');
  const result = applyChapterAiReviewFixes(
    draft,
    [second, first],
    new Map([
      ['f1', '甲乙'],
      ['f2', '丙丁'],
    ])
  );
  assert.equal(result.draftText, '甲乙。\n丙丁。\n戊。');
  assert.deepEqual(
    result.applied.map((item) => ({
      findingId: item.findingId,
      startOffset: item.startOffset,
      replacement: item.replacement,
    })),
    [
      { findingId: 'f1', startOffset: first.startOffset, replacement: '甲乙' },
      { findingId: 'f2', startOffset: second.startOffset, replacement: '丙丁' },
    ]
  );
});
