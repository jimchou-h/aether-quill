import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAPTER_REVIEW_RULES_MAX, computeChapterReviewRulesVersion } from '@aether-quill/config';
import { ProjectsService } from './projects.service';

const PROJECT_ID = 'rules-append-test';

function rule(id: string, text: string) {
  return { id, text, enabled: true };
}

function createService(rules: ReturnType<typeof rule>[] = []) {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  let persisted = 0;
  const fixture = { failPersistence: false };
  Object.assign(service, {
    settingsStore: new Map([
      [
        PROJECT_ID,
        {
          systemPromptText: '',
          activePersonaId: null,
          chapterSummaryPromptCount: 2,
          chapterSummaryMemoryCount: 3,
          generationTemperature: 0.7,
          contentSafetyCustomRules: [],
          chapterReviewRules: rules,
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
    ]),
    personasStore: new Map([[PROJECT_ID, []]]),
    checkAccess: () => undefined,
    getProjectOrThrow: () => undefined,
    ensureProjectState: () => undefined,
    writeProjectSettingsJson: () => {
      if (fixture.failPersistence) throw new Error('fixture settings write failed');
      persisted += 1;
    },
  });
  return {
    service,
    fixture,
    get persisted() {
      return persisted;
    },
  };
}

function errorMessage(error: unknown): string {
  if (!error || typeof error !== 'object' || !('getResponse' in error)) {
    return '';
  }
  const response = (error as { getResponse: () => unknown }).getResponse();
  return response && typeof response === 'object'
    ? String((response as { message?: unknown }).message ?? '')
    : '';
}

test('append adds one rule without replacing existing rules', async () => {
  const harness = createService([rule('rule-a', '避免连续破折号')]);
  const updated = await harness.service.updateSettings(PROJECT_ID, {
    chapterReviewRulesAppend: rule('rule-guide-entry-9', '短句推进冲突'),
  });

  assert.deepEqual(
    updated.chapterReviewRules.map((item) => item.id),
    ['rule-a', 'rule-guide-entry-9']
  );
  assert.equal(harness.persisted, 1);
  assert.equal(
    updated.chapterReviewRulesVersion,
    computeChapterReviewRulesVersion(updated.chapterReviewRules)
  );
});

test('append keeps the existing rule when the id is already present', async () => {
  const harness = createService([rule('rule-guide-entry-9', '作者手改后的规则')]);
  const updated = await harness.service.updateSettings(PROJECT_ID, {
    chapterReviewRulesAppend: rule('rule-guide-entry-9', '原始预填文案'),
  });

  assert.equal(updated.chapterReviewRules.length, 1);
  assert.equal(updated.chapterReviewRules[0]?.text, '作者手改后的规则');
});

test('append refuses ambiguous full replacement and append in one request', async () => {
  const harness = createService();
  await assert.rejects(
    () =>
      harness.service.updateSettings(PROJECT_ID, {
        chapterReviewRules: [rule('rule-a', '整表替换')],
        chapterReviewRulesAppend: rule('rule-b', '追加'),
      }),
    /不能同时整表替换和追加验收规则/
  );
});

test('append refuses to exceed the rule limit', async () => {
  const full = Array.from({ length: CHAPTER_REVIEW_RULES_MAX }, (_, index) =>
    rule(`rule-${index}`, `规则 ${index}`)
  );
  const harness = createService(full);
  try {
    await harness.service.updateSettings(PROJECT_ID, {
      chapterReviewRulesAppend: rule('rule-overflow', '超限'),
    });
    assert.fail('expected capacity rejection');
  } catch (error) {
    assert.match(errorMessage(error), /最多 50 条/);
  }
});

test('a failed append keeps existing rules readable and only publishes a successful retry', async () => {
  const harness = createService([rule('old', '保留原规则')]);
  const update = { chapterReviewRulesAppend: rule('new', '新增规则') };
  harness.fixture.failPersistence = true;
  await assert.rejects(harness.service.updateSettings(PROJECT_ID, update), /项目设置未提交/);
  assert.deepEqual(
    harness.service.getSettings(PROJECT_ID).chapterReviewRules.map(({ id }) => id),
    ['old']
  );
  harness.fixture.failPersistence = false;
  const saved = await harness.service.updateSettings(PROJECT_ID, update);
  assert.deepEqual(
    saved.chapterReviewRules.map(({ id }) => id),
    ['old', 'new']
  );
});
