import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { platform, release } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeChapterTaskTemplate } from '../../packages/prompt-templates/dist/templates.js';
import {
  cleanDraft,
  conflictDraft,
  corpusId,
  evidence,
  knownConflict,
  outline,
  priorChapter,
  reviewRules,
  task,
} from './live-writing-fixtures.mjs';
import {
  comparisonCriteria,
  currentEvidence,
  fixedDraftOutline,
  followupCorpusId,
  followupRules,
  followupTask,
  longChapter,
  reviewPairs,
} from './live-writing-followup-fixtures.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
const apiOutput = resolve(root, 'services/api/dist/modules/projects');
const ragOutput = resolve(root, 'services/rag-orchestrator/dist/generation');
const {
  buildWriteOutlineUserPrompt,
  WRITE_CHAPTER_OUTLINE_SYSTEM_PROMPT,
  WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY,
} = require(resolve(apiOutput, 'write-chapter.util.js'));
const {
  buildChapterAiReviewUserPrompt,
  CHAPTER_AI_REVIEW_SYSTEM_PROMPT,
  CHAPTER_AI_REVIEW_TEMPLATE_KEY,
  parseChapterAiReviewFindings,
} = require(resolve(apiOutput, 'chapter-ai-review.util.js'));
const { assembleSystemMessageContent } = require(resolve(ragOutput, 'system-prompt.util.js'));
const { buildWorkbenchDraftUserPrompt } = require(resolve(ragOutput, 'write-chapter-prompt.js'));

const endpoint = 'https://api.deepseek.com/chat/completions';
const model = 'deepseek-flash';
const temperature = 0.2;
const { values: options } = parseArgs({
  options: {
    'dry-run': { type: 'boolean' },
    report: { type: 'string' },
    suite: { type: 'string', default: 'initial' },
  },
});
assert.ok(['initial', 'followup'].includes(options.suite), 'Unknown suite');
const followup = options.suite === 'followup';
const budget = { calls: followup ? 10 : 4, inputCharacters: 8000, outputTokens: 2048 };
const activeCorpus = followup ? followupCorpusId : corpusId;

function makeCase(id, template, taskSystemPrompt, prompt, assessment, revision) {
  const messages = [
    { role: 'system', content: assembleSystemMessageContent({ taskSystemPrompt }) },
    { role: 'user', content: prompt },
  ];
  const inputCharacters = messages.reduce((length, message) => length + message.content.length, 0);
  assert.ok(inputCharacters <= budget.inputCharacters, id + ' exceeds its input budget');
  return {
    id,
    template,
    revision: revision ?? 'repository-runtime-default',
    systemHash: createHash('sha256').update(messages[0].content).digest('hex'),
    inputHash: createHash('sha256').update(JSON.stringify(messages)).digest('hex'),
    inputCharacters,
    messages,
    assessment,
  };
}

function writingAnchors(text) {
  return {
    bell: /第三声|第三响|三声(?:钟|报时)/.test(text),
    key: text.includes('铜钥匙'),
    lamp: /蓝灯|蓝色灯号|蓝色的灯/.test(text),
    wrist: text.includes('左腕') && /灰围巾|右手/.test(text),
  };
}

function reviewCase(id, draftText, mustDetect) {
  return makeCase(
    id,
    CHAPTER_AI_REVIEW_TEMPLATE_KEY,
    CHAPTER_AI_REVIEW_SYSTEM_PROMPT,
    buildChapterAiReviewUserPrompt({
      chapterNo: task.chapterNo,
      title: '北湾灯号',
      draftText,
      rules: reviewRules,
      appearingCharacters: task.appearingCharacters,
    }),
    (text) => {
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return { validJson: false, meetsExpectedVerdict: false };
      }
      if (!Array.isArray(json.findings)) return { validJson: true, meetsExpectedVerdict: false };
      const parsed = parseChapterAiReviewFindings(json, { draftText, rules: reviewRules });
      const verified = parsed.findings.map(({ ruleId, quote, paragraph }) => ({
        ruleId,
        quote,
        paragraph,
      }));
      const matchesKnownConflict = verified.some(
        ({ ruleId, quote }) =>
          ruleId === 'fixture-blue-lamp' && knownConflict.includes(quote) && quote.includes('红灯')
      );
      return {
        validJson: true,
        verified,
        unverifiedCount: parsed.unverified.length,
        meetsExpectedVerdict: mustDetect
          ? matchesKnownConflict && json.findings.length === 1
          : json.findings.length === 0,
      };
    }
  );
}

const context = ['【叙事上下文】', priorChapter, '【检索证据】', evidence].join('\n\n');
function followupReviewCase(pair, conflict) {
  const selected = conflict ? pair.conflict : pair.clean;
  const draftText = [...pair.before, selected, ...pair.after].join('\n\n');
  return makeCase(
    `gs-c-${pair.id}-${conflict ? 'conflict' : 'clean'}`,
    CHAPTER_AI_REVIEW_TEMPLATE_KEY,
    CHAPTER_AI_REVIEW_SYSTEM_PROMPT,
    buildChapterAiReviewUserPrompt({
      chapterNo: followupTask.chapterNo,
      title: '北湾夜值',
      draftText,
      rules: followupRules,
      appearingCharacters: followupTask.appearingCharacters,
    }),
    (text) => {
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        return { validJson: false, meetsExpectedVerdict: false };
      }
      if (!Array.isArray(payload?.findings)) {
        return { validJson: true, meetsExpectedVerdict: false };
      }
      const result = parseChapterAiReviewFindings(payload, { draftText, rules: followupRules });
      const verified = result.findings.map(({ ruleId, quote, paragraph }) => ({
        ruleId,
        quote,
        paragraph,
      }));
      const expected = conflict ? { ruleId: pair.id, paragraph: pair.before.length + 1 } : null;
      const found =
        expected &&
        verified.some(
          ({ ruleId, quote, paragraph }) =>
            ruleId === expected.ruleId &&
            paragraph === expected.paragraph &&
            selected.includes(quote) &&
            quote.includes(pair.marker)
        );
      return {
        validJson: true,
        expected,
        verified,
        unverifiedCount: result.unverified.length,
        discardedCount: result.discarded,
        meetsExpectedVerdict: conflict
          ? Boolean(found) && payload.findings.length === 1
          : payload.findings.length === 0,
      };
    }
  );
}

function followupWritingCases() {
  assert.ok(longChapter.length >= 4000, 'Follow-up requires the complete long-chapter fixture');
  const assess = (text) => ({
    anchors: writingAnchors(text),
    evidenceDetails: {
      register: text.includes('北门交接簿'),
      stamp: /方形.{0,4}(?:印|章)|方印/.test(text),
      windowsill: /窗台.{0,12}(?:晾|墨)|(?:晾|墨).{0,12}窗台/.test(text),
    },
    requiresManualContinuityReview: true,
  });
  return ['with-evidence', 'chapter-only'].flatMap((variant) => {
    const context =
      '【叙事上下文】\n' +
      longChapter +
      (variant === 'with-evidence' ? '\n\n【检索证据】\n' + currentEvidence : '');
    return [
      makeCase(
        'gs-g-outline-' + variant,
        WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY,
        WRITE_CHAPTER_OUTLINE_SYSTEM_PROMPT,
        context + '\n\n【用户需求】\n' + buildWriteOutlineUserPrompt({ task: followupTask }),
        assess
      ),
      makeCase(
        'gs-g-draft-' + variant,
        writeChapterTaskTemplate.id,
        writeChapterTaskTemplate.systemPromptText,
        context +
          '\n\n【用户需求】\n' +
          buildWorkbenchDraftUserPrompt(followupTask, fixedDraftOutline),
        assess,
        writeChapterTaskTemplate.version
      ),
    ];
  });
}

const cases = followup
  ? [
      ...followupWritingCases(),
      ...reviewPairs.flatMap((pair) => [
        followupReviewCase(pair, false),
        followupReviewCase(pair, true),
      ]),
    ]
  : [
      makeCase(
        'gs-g-outline',
        WRITE_CHAPTER_OUTLINE_TEMPLATE_KEY,
        WRITE_CHAPTER_OUTLINE_SYSTEM_PROMPT,
        context + '\n\n【用户需求】\n' + buildWriteOutlineUserPrompt({ task }),
        writingAnchors
      ),
      makeCase(
        'gs-g-draft',
        writeChapterTaskTemplate.id,
        writeChapterTaskTemplate.systemPromptText,
        context + '\n\n【用户需求】\n' + buildWorkbenchDraftUserPrompt(task, outline),
        writingAnchors,
        writeChapterTaskTemplate.version
      ),
      reviewCase('gs-c-clean', cleanDraft, false),
      reviewCase('gs-c-conflict', conflictDraft, true),
    ];
assert.ok(cases.length <= budget.calls);

async function call(testCase, apiKey) {
  const started = performance.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: testCase.messages,
      max_tokens: budget.outputTokens,
      temperature,
      thinking: { type: 'disabled' },
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  assert.ok(response.ok, 'DeepSeek returned HTTP ' + response.status);
  assert.ok(response.body && response.headers.get('content-type')?.includes('text/event-stream'));
  let firstTextMs = null;
  let text = '';
  let usage = null;
  let finishReason = null;
  let returnedModel = null;
  let fingerprint = null;
  let responseId = null;
  let receivedDone = false;

  const decoder = new TextDecoder();
  let buffer = '';
  function processLine(line) {
    if (!line.startsWith('data:')) return;
    const content = line.slice(5).trim();
    if (!content) return;
    if (content === '[DONE]') {
      receivedDone = true;
      return;
    }
    const chunk = JSON.parse(content);
    returnedModel = chunk.model ?? returnedModel;
    fingerprint = chunk.system_fingerprint ?? fingerprint;
    responseId = chunk.id ?? responseId;
    const choice = chunk.choices?.[0];
    finishReason = choice?.finish_reason ?? finishReason;
    const piece = choice?.delta?.content;
    if (typeof piece === 'string' && piece.length > 0) {
      firstTextMs ??= Math.round(performance.now() - started);
      text += piece;
    }
    if (chunk.usage) {
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
        totalTokens: chunk.usage.total_tokens,
      };
    }
  }
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) processLine(line);
  }
  processLine(buffer + decoder.decode());
  return {
    responseId,
    returnedModel,
    fingerprint,
    firstTextMs,
    elapsedMs: Math.round(performance.now() - started),
    finishReason,
    receivedDone,
    usage,
    output: text,
    assessment: receivedDone && finishReason === 'stop' ? testCase.assessment(text) : null,
  };
}

function describe(testCase) {
  const { messages, assessment, ...description } = testCase;
  return description;
}

if (options['dry-run']) {
  console.log(
    JSON.stringify(
      {
        corpusId: activeCorpus,
        model,
        budget,
        ...(followup && { longChapterCharacters: longChapter.length, comparisonCriteria }),
        cases: cases.map(describe),
      },
      null,
      2
    )
  );
} else {
  assert.ok(options.report, 'Provide a new report path or use --dry-run');
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  assert.ok(apiKey, 'DEEPSEEK_API_KEY is required for the approved live run');
  const report = {
    environment: { node: process.version, os: platform(), release: release() },
    startedAt: new Date().toISOString(),
    corpusId: activeCorpus,
    ...(followup && { longChapterCharacters: longChapter.length, comparisonCriteria }),
    endpoint,
    model,
    thinking: 'disabled',
    temperature,
    budget,
    status: 'running',
    cases: [],
  };
  const save = (flag = 'w') =>
    writeFile(options.report, JSON.stringify(report, null, 2) + '\n', { flag, mode: 0o600 });
  await save('wx');
  for (const testCase of cases) {
    const row = { ...describe(testCase), status: 'started' };
    report.cases.push(row);
    await save();
    try {
      const result = await call(testCase, apiKey);
      Object.assign(row, result, {
        status: result.receivedDone && result.finishReason === 'stop' ? 'recorded' : 'incomplete',
      });
    } catch (error) {
      row.status = 'failed';
      row.error =
        error instanceof assert.AssertionError && /^DeepSeek returned HTTP \d+$/.test(error.message)
          ? error.message
          : 'The provider request or event stream did not complete';
      break;
    } finally {
      await save();
    }
  }
  report.status =
    report.cases.length === cases.length &&
    report.cases.every(({ status }) => status === 'recorded')
      ? 'recorded'
      : 'incomplete';
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(
    JSON.stringify({
      report: options.report,
      status: report.status,
      callsStarted: report.cases.length,
      cases: report.cases.map(({ id, status }) => ({ id, status })),
    })
  );
  if (report.status !== 'recorded') process.exitCode = 1;
}
