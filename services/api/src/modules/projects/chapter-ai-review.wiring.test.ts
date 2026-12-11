/**
 * AI 验收接线守卫：契约、路由、服务编排与设置持久化入口。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const OPENAPI_PATH = path.resolve(__dirname, '../../../../../openapi/openapi.yaml');
const OPENAPI_FIX_PATH = path.resolve(
  __dirname,
  '../../../../../openapi/paths/projects/chapter-optimize-ai-review-fix.yaml'
);
const CONTROLLER_PATH = path.resolve(__dirname, 'projects.controller.ts');
const SERVICE_PATH = path.resolve(__dirname, 'projects.service.ts');
const EXTENSIONS_PATH = path.resolve(__dirname, 'project-settings.extensions.ts');
const ERROR_CODES_PATH = path.resolve(
  __dirname,
  '../../../../../packages/shared-types/src/error-codes.ts'
);

test('OpenAPI 注册 ai-review 路径并声明请求/结果必需字段', () => {
  const yaml = readFileSync(OPENAPI_PATH, 'utf8');
  assert.match(
    yaml,
    /\/api\/projects\/\{id\}\/knowledge\/chapters\/\{chapterNo\}\/optimize\/ai-review:/
  );
  assert.match(yaml, /ChapterAiReviewRequest:/);
  assert.match(yaml, /ChapterAiReviewResult:/);
  assert.match(yaml, /ChapterAiReviewFinding:/);
  assert.match(yaml, /ChapterAiReviewUnverifiedItem:/);

  const requestSchema = yaml.slice(
    yaml.indexOf('ChapterAiReviewRequest:'),
    yaml.indexOf('ChapterAiReviewFinding:')
  );
  assert.match(requestSchema, /draftText:/);
  assert.match(requestSchema, /maxLength: 200000/);

  const resultSchema = yaml.slice(
    yaml.indexOf('ChapterAiReviewResult:'),
    yaml.indexOf('ChapterOptimizeWorkbenchFixSpanRequest:')
  );
  for (const field of ['traceId', 'rulesVersion', 'findings', 'unverified']) {
    assert.match(resultSchema, new RegExp(`\\b${field}\\b`));
  }
});

test('OpenAPI 在设置读写中暴露 chapterReviewRules', () => {
  const yaml = readFileSync(OPENAPI_PATH, 'utf8');
  assert.match(yaml, /ProjectChapterReviewRule:/);
  const settingsSchema = yaml.slice(
    yaml.indexOf('    ProjectSettings:'),
    yaml.indexOf('    ProjectSettingsUpdate:')
  );
  assert.match(settingsSchema, /chapterReviewRules:/);
  assert.match(settingsSchema, /- chapterReviewRules/);
  assert.match(settingsSchema, /chapterReviewRulesVersion:/);
  assert.match(settingsSchema, /- chapterReviewRulesVersion/);

  const service = readFileSync(SERVICE_PATH, 'utf8');
  const serialize = service.slice(
    service.indexOf('private serializeProjectSettings'),
    service.indexOf('private jsonMirrorNeedsExtensionBackfill')
  );
  assert.match(serialize, /chapterReviewRulesVersion: computeChapterReviewRulesVersion/);
});

test('controller 暴露 ai-review 路由并转交服务', () => {
  const controller = readFileSync(CONTROLLER_PATH, 'utf8');
  assert.match(controller, /@Post\(':id\/knowledge\/chapters\/:chapterNo\/optimize\/ai-review'\)/);
  assert.match(controller, /optimizeChapterAiReview\(/);
});

test('service 在调用模型前校验规则、并发与完成状态', () => {
  const service = readFileSync(SERVICE_PATH, 'utf8');
  const start = service.indexOf('async optimizeChapterAiReview');
  const end = service.indexOf('async optimizeChapterAiReviewFix');
  assert.ok(start >= 0 && end > start, 'optimizeChapterAiReview 未定义或顺序异常');
  const method = service.slice(start, end);

  assert.match(method, /assertChapterAiReviewRequest/);
  assert.match(method, /selectEnabledChapterReviewRules/);
  assert.match(method, /1341/);
  assert.match(method, /chapterAiReviewInFlight/);
  assert.match(method, /1345/);
  assert.match(method, /callOrchestratorGeneratePlainTextDetailed/);
  assert.match(method, /CHAPTER_AI_REVIEW_TEMPLATE_KEY/);
  assert.match(method, /finishReason/);
  assert.match(method, /1342/);
  assert.match(method, /parseChapterAiReviewFindings/);
  assert.match(method, /computeChapterReviewRulesVersion/);
});

test('settings extensions 透传 chapterReviewRules 并在镜像中清洗', () => {
  const source = readFileSync(EXTENSIONS_PATH, 'utf8');
  assert.match(source, /chapterReviewRules/);
  assert.match(source, /sanitizeProjectChapterReviewRules/);
});

test('OpenAPI 注册 ai-review/fix 路径并声明规则版本、所选条目与结果字段', () => {
  const yaml = readFileSync(OPENAPI_PATH, 'utf8');
  assert.match(
    yaml,
    /\/api\/projects\/\{id\}\/knowledge\/chapters\/\{chapterNo\}\/optimize\/ai-review\/fix:/
  );
  assert.match(yaml, /ChapterAiReviewFixRequest:/);
  assert.match(yaml, /ChapterAiReviewFixSelection:/);
  assert.match(yaml, /ChapterAiReviewFixApplied:/);
  assert.match(yaml, /ChapterAiReviewFixResult:/);

  const requestSchema = yaml.slice(
    yaml.indexOf('ChapterAiReviewFixRequest:'),
    yaml.indexOf('ChapterAiReviewFixApplied:')
  );
  for (const field of ['draftText', 'rulesVersion', 'items']) {
    assert.match(requestSchema, new RegExp(`\\b${field}\\b`));
  }
  assert.match(requestSchema, /maxItems: 20/);

  const resultSchema = yaml.slice(
    yaml.indexOf('ChapterAiReviewFixResult:'),
    yaml.indexOf('ChapterOptimizeWorkbenchFixSpanRequest:')
  );
  for (const field of ['traceId', 'rulesVersion', 'draftText', 'applied']) {
    assert.match(resultSchema, new RegExp(`\\b${field}\\b`));
  }

  const pathFile = readFileSync(OPENAPI_FIX_PATH, 'utf8');
  assert.match(pathFile, /1343/);
  assert.match(pathFile, /1344/);
  assert.match(pathFile, /1345/);
});

test('controller 暴露 ai-review/fix 路由并转交服务', () => {
  const controller = readFileSync(CONTROLLER_PATH, 'utf8');
  assert.match(
    controller,
    /@Post\(':id\/knowledge\/chapters\/:chapterNo\/optimize\/ai-review\/fix'\)/
  );
  assert.match(controller, /optimizeChapterAiReviewFix\(/);
});

test('fix service 先校验规则版本/选区，再整批替换，失败不写回', () => {
  const service = readFileSync(SERVICE_PATH, 'utf8');
  const start = service.indexOf('async optimizeChapterAiReviewFix');
  const end = service.indexOf('async optimizeChapterWorkbenchFixSpanStream');
  assert.ok(start >= 0 && end > start, 'optimizeChapterAiReviewFix 未定义或顺序异常');
  const method = service.slice(start, end);

  assert.match(method, /assertChapterAiReviewFixRequest/);
  assert.match(method, /validateChapterAiReviewFixSelections/);
  assert.match(method, /1343/);
  assert.match(method, /chapterAiReviewFixInFlight/);
  assert.match(method, /1345/);
  assert.match(method, /CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY/);
  assert.match(method, /callOrchestratorGeneratePlainTextDetailed/);
  assert.match(method, /parseChapterAiReviewFixResult/);
  assert.match(method, /1344/);
  assert.match(method, /applyChapterAiReviewFixes/);
});

test('error codes 1343/1344 已登记并映射到 400/502', () => {
  const source = readFileSync(ERROR_CODES_PATH, 'utf8');
  assert.match(source, /ChapterAiReviewFixStale: 1343/);
  assert.match(source, /ChapterAiReviewFixIncomplete: 1344/);
  assert.match(source, /errorCode === 1343\) return 400/);
  assert.match(source, /errorCode === 1344\) return 502/);
});
