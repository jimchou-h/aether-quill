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
    persistState: () => {
      persisted += 1;
    },
  });
  return {
    service,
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

test('append adds one rule without replacing existing rules', () => {
  const harness = createService([rule('rule-a', '避免连续破折号')]);
  const updated = harness.service.updateSettings(PROJECT_ID, {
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

test('append keeps the existing rule when the id is already present', () => {
  const harness = createService([rule('rule-guide-entry-9', '作者手改后的规则')]);
  const updated = harness.service.updateSettings(PROJECT_ID, {
    chapterReviewRulesAppend: rule('rule-guide-entry-9', '原始预填文案'),
  });

  assert.equal(updated.chapterReviewRules.length, 1);
  assert.equal(updated.chapterReviewRules[0]?.text, '作者手改后的规则');
});

test('append refuses ambiguous full replacement and append in one request', () => {
  const harness = createService();
  assert.throws(
    () =>
      harness.service.updateSettings(PROJECT_ID, {
        chapterReviewRules: [rule('rule-a', '整表替换')],
        chapterReviewRulesAppend: rule('rule-b', '追加'),
      }),
    /不能同时整表替换和追加验收规则/
  );
});

test('append refuses to exceed the rule limit', () => {
  const full = Array.from({ length: CHAPTER_REVIEW_RULES_MAX }, (_, index) =>
    rule(`rule-${index}`, `规则 ${index}`)
  );
  const harness = createService(full);
  try {
    harness.service.updateSettings(PROJECT_ID, {
      chapterReviewRulesAppend: rule('rule-overflow', '超限'),
    });
    assert.fail('expected capacity rejection');
  } catch (error) {
    assert.match(errorMessage(error), /最多 50 条/);
  }
});
