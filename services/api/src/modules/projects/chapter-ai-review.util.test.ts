import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertChapterAiReviewRequest,
  buildChapterAiReviewUserPrompt,
  hasChapterAiReviewPayload,
  parseChapterAiReviewFindings,
  splitChapterReviewParagraphs,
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
