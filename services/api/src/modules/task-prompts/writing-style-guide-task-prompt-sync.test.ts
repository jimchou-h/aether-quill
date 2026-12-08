/**
 * 守卫文风指南提取 task prompt 的四处同步：util 运行时种子、API 白名单、
 * orchestrator 兜底、prompt-templates 登记保持一致。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY,
  WRITING_STYLE_GUIDE_SYSTEM_PROMPT,
} from '../projects/writing-style-guide.util';
import { TASK_PROMPT_DEFINITIONS, getWarehouseDefaultTaskPromptText } from './task-prompt-defaults';

const ORCHESTRATOR_DEFAULTS_PATH = path.resolve(
  __dirname,
  '../../../../rag-orchestrator/src/generation/task-prompt-defaults.ts'
);
const PROMPT_TEMPLATES_PATH = path.resolve(
  __dirname,
  '../../../../../packages/prompt-templates/src/templates.ts'
);

test('文风指南提取 prompt 已进入 Settings 白名单并归入文风库', () => {
  const definition = TASK_PROMPT_DEFINITIONS.find(
    (item) => item.templateKey === WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY
  );
  assert.ok(definition, `missing ${WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY}`);
  assert.equal(definition.name, '文风库 · 从章节提取指南');
  assert.equal(definition.defaultText, WRITING_STYLE_GUIDE_SYSTEM_PROMPT);
  assert.equal(
    getWarehouseDefaultTaskPromptText(WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY),
    WRITING_STYLE_GUIDE_SYSTEM_PROMPT
  );
});

test('文风指南提取 prompt 要求逐字引文、段落定位与替换依据', () => {
  for (const marker of [
    '"suggestions"',
    'paragraph',
    '逐字',
    'baseEntryId',
    'before / after',
    '{"suggestions":[]}',
  ]) {
    assert.ok(WRITING_STYLE_GUIDE_SYSTEM_PROMPT.includes(marker), `缺少 ${marker}`);
  }
});

test('orchestrator 与 prompt-templates 兜底逐行文本与 util 运行时种子一致', () => {
  const orchestrator = readFileSync(ORCHESTRATOR_DEFAULTS_PATH, 'utf8');
  const templates = readFileSync(PROMPT_TEMPLATES_PATH, 'utf8');
  assert.ok(orchestrator.includes(`'${WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY}'`));
  assert.ok(templates.includes(`id: '${WRITING_STYLE_GUIDE_EXTRACT_TEMPLATE_KEY}'`));

  const lines = WRITING_STYLE_GUIDE_SYSTEM_PROMPT.split('\n');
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
  assert.deepEqual(missingTemplates, [], `prompt-templates 缺少：\n${missingTemplates.join('\n')}`);
});
