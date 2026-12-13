import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chapterOptimizePlanTemplate } from '@aether-quill/prompt-templates';
import {
  repositoryPlanPromptVersion,
  resolveTaskSystemPromptFromContext,
  resolveWarehouseTaskPromptDefault,
} from './task-prompt-defaults';

describe('task-prompt-defaults', () => {
  it('uses the existing plan runtime messages and identifies their repository version', () => {
    const templateKey = chapterOptimizePlanTemplate.id;
    const text = resolveTaskSystemPromptFromContext({ templateKey });
    assert.equal(text, chapterOptimizePlanTemplate.systemPromptText);
    assert.equal(repositoryPlanPromptVersion(templateKey, text), '1.1.0');
    assert.equal(
      createHash('sha256').update(chapterOptimizePlanTemplate.systemPromptText).digest('hex'),
      '8fcec8aea50b82b5d38f0d72cb306aae2e3e672167c879af014650d028c0fc76'
    );
    const frozen = resolveTaskSystemPromptFromContext({
      templateKey,
      systemPromptOverride: '冻结在较早会话的方案 Prompt',
      taskPrompts: { [templateKey]: '新发布的项目方案 Prompt' },
    });
    assert.equal(frozen, '冻结在较早会话的方案 Prompt');
    assert.equal(repositoryPlanPromptVersion(templateKey, frozen), undefined);
  });

  it('resolves override with highest priority', () => {
    assert.equal(
      resolveTaskSystemPromptFromContext({
        templateKey: 'chapter.optimize.plan',
        systemPromptOverride: '临时补丁',
        taskPrompts: { 'chapter.optimize.plan': '项目已发布' },
      }),
      '临时补丁'
    );
  });

  it('falls back to synced task prompt then warehouse default', () => {
    assert.equal(
      resolveTaskSystemPromptFromContext({
        templateKey: 'chapter.optimize.plan',
        taskPrompts: { 'chapter.optimize.plan': '项目已发布' },
      }),
      '项目已发布'
    );
    assert.match(
      resolveTaskSystemPromptFromContext({
        templateKey: 'chapter.optimize.plan',
      }) ?? '',
      /优化方案/
    );
    assert.match(
      resolveWarehouseTaskPromptDefault('chapter.optimize.draft') ?? '',
      /指定的改写拍点.*实质变化/
    );
    assert.equal(resolveWarehouseTaskPromptDefault('chapter.compliance.outline'), undefined);
    assert.equal(resolveWarehouseTaskPromptDefault('chapter.pipeline.character'), undefined);
    assert.equal(resolveWarehouseTaskPromptDefault('chapter.optimize.typo-check'), undefined);
    assert.doesNotMatch(
      resolveWarehouseTaskPromptDefault('chapter.optimize.draft') ?? '',
      /不是待勾选的句级清单/
    );
  });

  it('returns undefined for unknown template key without override', () => {
    assert.equal(
      resolveTaskSystemPromptFromContext({
        templateKey: 'unknown.task',
      }),
      undefined
    );
  });

  it('includes workbench warehouse defaults', () => {
    assert.match(
      resolveWarehouseTaskPromptDefault('chapter.optimize.workbench-draft-sex') ?? '',
      /<range-original>/
    );
    assert.match(
      resolveWarehouseTaskPromptDefault('chapter.optimize.workbench-draft-prose') ?? '',
      /禁止按感官加料要求/
    );
    assert.match(
      resolveWarehouseTaskPromptDefault('chapter.optimize.workbench-review') ?? '',
      /\{"items":\[\]\}/
    );
    assert.match(
      resolveWarehouseTaskPromptDefault('chapter.optimize.workbench-fix-span') ?? '',
      /<span-original>/
    );
  });
});
