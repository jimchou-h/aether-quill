import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chapterOptimizePlanTemplate, templateRegistry } from '@aether-quill/prompt-templates';
import {
  CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY,
  CHAPTER_OPTIMIZE_PLAN_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY,
} from '../projects/chapter-optimize.util';
import {
  CHAPTER_AUTO_LOOP_PLAN_SYSTEM_PROMPT,
  CHAPTER_AUTO_LOOP_PLAN_TEMPLATE_KEY,
} from '../projects/chapter-auto-loop.util';
import {
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_SYSTEM_PROMPT,
  CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY,
} from '../projects/chapter-optimize-workbench.util';
import { TASK_PROMPT_DEFINITIONS, getWarehouseDefaultTaskPromptText } from './task-prompt-defaults';
import { TaskPromptsService } from './task-prompts.service';

describe('task prompt warehouse defaults', () => {
  it('TASK_PROMPT_DEFINITIONS align with keep-path util constants', () => {
    const byKey = Object.fromEntries(
      TASK_PROMPT_DEFINITIONS.map((item) => [item.templateKey, item.defaultText])
    );
    assert.equal(byKey[CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY], CHAPTER_OPTIMIZE_PLAN_SYSTEM_PROMPT);
    assert.equal(
      byKey[CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY],
      CHAPTER_OPTIMIZE_DIRECT_DRAFT_SYSTEM_PROMPT
    );
    assert.equal(byKey[CHAPTER_AUTO_LOOP_PLAN_TEMPLATE_KEY], CHAPTER_AUTO_LOOP_PLAN_SYSTEM_PROMPT);
    assert.equal(
      byKey[CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_TEMPLATE_KEY],
      CHAPTER_OPTIMIZE_WORKBENCH_DRAFT_SEX_SYSTEM_PROMPT
    );
    const directDef = TASK_PROMPT_DEFINITIONS.find(
      (item) => item.templateKey === CHAPTER_OPTIMIZE_DIRECT_DRAFT_TEMPLATE_KEY
    );
    assert.equal(directDef?.name, '文笔优化 · 直接正文');
    assert.equal(byKey['chapter.optimize.typo-fix'], undefined);
    assert.equal(byKey['chapter.pipeline.character'], undefined);
    assert.equal(byKey['chapter.compliance.outline'], undefined);
  });
});

describe('task prompt runtime resolution chain', () => {
  function createService() {
    const projects = new Map<string, { id: string }>();
    const projectsService = {
      findOne: (projectId: string) => {
        if (!projects.has(projectId)) {
          throw new Error('not found');
        }
        return { id: projectId };
      },
    };
    return {
      service: new TaskPromptsService(projectsService as never),
      projects,
    };
  }

  it('resolveTaskSystemPrompt uses published text over warehouse default', () => {
    const { service, projects } = createService();
    const projectId = 'p-runtime-1';
    projects.set(projectId, { id: projectId });

    const custom = '项目自定义文笔方案 prompt';
    service.saveDraft(projectId, CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY, custom);
    service.publish(projectId, CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY);

    assert.equal(
      service.resolveTaskSystemPrompt(projectId, CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY),
      custom
    );
    assert.notEqual(
      service.resolveTaskSystemPrompt(projectId, CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY),
      getWarehouseDefaultTaskPromptText(CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY)
    );
  });

  it('getEffectivePublishedTaskPromptsMap includes all whitelist keys for orchestrator sync', () => {
    const { service, projects } = createService();
    const projectId = 'p-runtime-2';
    projects.set(projectId, { id: projectId });

    const map = service.getEffectivePublishedTaskPromptsMap(projectId);
    assert.equal(Object.keys(map).length, TASK_PROMPT_DEFINITIONS.length);
    assert.match(map[CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY] ?? '', /./);
  });

  it('retains the versioned default until publish and restores it on rollback', () => {
    const { service, projects } = createService();
    const projectId = randomUUID();
    projects.set(projectId, { id: projectId });
    const key = CHAPTER_OPTIMIZE_PLAN_TEMPLATE_KEY;
    const base = service.getDetail(projectId, key);
    const warehouse = templateRegistry[key];
    assert.equal(warehouse, chapterOptimizePlanTemplate);
    assert.equal(base.version, 0);
    assert.equal(base.defaultText, warehouse?.systemPromptText);

    const beforePublish = service.saveDraft(projectId, key, '合成方案草稿 A');
    assert.equal(service.getEffectivePublishedTaskPromptsMap(projectId)[key], base.defaultText);
    const firstPublish = service.publish(projectId, key);
    assert.ok(firstPublish.version > beforePublish.version);
    assert.equal(service.getEffectivePublishedTaskPromptsMap(projectId)[key], '合成方案草稿 A');

    service.saveDraft(projectId, key, '合成方案草稿 B');
    assert.equal(service.getEffectivePublishedTaskPromptsMap(projectId)[key], '合成方案草稿 A');
    const current = service.publish(projectId, key);
    const rolled = service.rollback(projectId, key, beforePublish.version);
    assert.ok(rolled.version > current.version);
    assert.equal(service.getEffectivePublishedTaskPromptsMap(projectId)[key], base.defaultText);
  });
});
