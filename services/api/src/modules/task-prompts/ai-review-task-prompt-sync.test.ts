/**
 * 守卫 AI 验收 task prompt 的四处同步：util 运行时种子、API 白名单、
 * orchestrator 兜底、prompt-templates 登记保持一致。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT,
  CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY,
  CHAPTER_AI_REVIEW_SYSTEM_PROMPT,
  CHAPTER_AI_REVIEW_TEMPLATE_KEY,
} from '../projects/chapter-ai-review.util';
import { TASK_PROMPT_DEFINITIONS, getWarehouseDefaultTaskPromptText } from './task-prompt-defaults';

const ORCHESTRATOR_DEFAULTS_PATH = path.resolve(
  __dirname,
  '../../../../rag-orchestrator/src/generation/task-prompt-defaults.ts'
);
const PROMPT_TEMPLATES_PATH = path.resolve(
  __dirname,
  '../../../../../packages/prompt-templates/src/templates.ts'
);

test('AI 验收 prompt 已进入 Settings 可配置白名单并归入文笔优化', () => {
  const definition = TASK_PROMPT_DEFINITIONS.find(
    (item) => item.templateKey === CHAPTER_AI_REVIEW_TEMPLATE_KEY
  );
  assert.ok(definition, `missing ${CHAPTER_AI_REVIEW_TEMPLATE_KEY}`);
  assert.ok(definition.name.startsWith('文笔优化 ·'));
  assert.equal(definition.defaultText, CHAPTER_AI_REVIEW_SYSTEM_PROMPT);
  assert.equal(
    getWarehouseDefaultTaskPromptText(CHAPTER_AI_REVIEW_TEMPLATE_KEY),
    CHAPTER_AI_REVIEW_SYSTEM_PROMPT
  );
});

test('AI 验收 prompt 要求逐字引用并可返回空清单', () => {
  for (const marker of ['"findings"', '逐字', 'before', 'after', '{"findings":[]}']) {
    assert.ok(CHAPTER_AI_REVIEW_SYSTEM_PROMPT.includes(marker), `缺少 ${marker}`);
  }
});

test('AI 验收定点修复 prompt 已进入 Settings 白名单并归入文笔优化', () => {
  const definition = TASK_PROMPT_DEFINITIONS.find(
    (item) => item.templateKey === CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY
  );
  assert.ok(definition, `missing ${CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY}`);
  assert.ok(definition.name.startsWith('文笔优化 ·'));
  assert.equal(definition.defaultText, CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT);
  assert.equal(
    getWarehouseDefaultTaskPromptText(CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY),
    CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT
  );
});

test('AI 验收定点修复 prompt 要求每条所选 findingId 恰好一条替换', () => {
  for (const marker of ['"fixes"', 'findingId', 'replacement', '不得新增或遗漏']) {
    assert.ok(CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT.includes(marker), `缺少 ${marker}`);
  }
});

test('orchestrator 与 prompt-templates 兜底逐行文本与 util 运行时种子一致', () => {
  const orchestrator = readFileSync(ORCHESTRATOR_DEFAULTS_PATH, 'utf8');
  const templates = readFileSync(PROMPT_TEMPLATES_PATH, 'utf8');
  for (const prompt of [
    { key: CHAPTER_AI_REVIEW_TEMPLATE_KEY, text: CHAPTER_AI_REVIEW_SYSTEM_PROMPT },
    { key: CHAPTER_AI_REVIEW_FIX_TEMPLATE_KEY, text: CHAPTER_AI_REVIEW_FIX_SYSTEM_PROMPT },
  ]) {
    assert.ok(orchestrator.includes(`'${prompt.key}'`), `orchestrator 缺少 ${prompt.key}`);
    assert.ok(templates.includes(`id: '${prompt.key}'`), `prompt-templates 缺少 ${prompt.key}`);

    const lines = prompt.text.split('\n');
    const missingOrchestrator = lines.filter(
      (line) => !orchestrator.includes(line.replace(/\\/g, '\\\\').replace(/'/g, "\\'"))
    );
    assert.deepEqual(
      missingOrchestrator,
      [],
      `orchestrator 缺少：\n${missingOrchestrator.join('\n')}`
    );
    const missingTemplates = lines.filter(
      (line) => !templates.includes(line.replace(/\\/g, '\\\\').replace(/'/g, "\\'"))
    );
    assert.deepEqual(
      missingTemplates,
      [],
      `prompt-templates 缺少：\n${missingTemplates.join('\n')}`
    );
  }
});
