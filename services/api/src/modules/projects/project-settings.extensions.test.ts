import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyProjectSettingsJsonExtensions,
  pickProjectSettingsJsonExtensions,
  serializeProjectSettingsForJsonMirror,
} from './project-settings.extensions';

test('旧事件卡设置不再写入项目扩展，关系事件设置保持', () => {
  const legacy = {
    eventCardMemoryEnabled: true,
    generateEventCardsOnSave: true,
    generateRelationEventsOnSave: true,
  };
  const picked = pickProjectSettingsJsonExtensions(legacy);
  assert.equal('eventCardMemoryEnabled' in picked, false);
  assert.equal('generateEventCardsOnSave' in picked, false);
  assert.equal(picked.generateRelationEventsOnSave, true);
});

test('pickProjectSettingsJsonExtensions keeps content safety rules', () => {
  const picked = pickProjectSettingsJsonExtensions({
    contentSafetyCustomRules: [{ id: 'a', pattern: '词', severity: 'low', enabled: true }],
    chapterOptimizeSegmentCharSize: 2000,
  });
  assert.equal(picked.contentSafetyCustomRules?.length, 1);
  assert.equal(picked.chapterOptimizeSegmentCharSize, 2000);
});

test('applyProjectSettingsJsonExtensions writes sanitized rules', () => {
  const target: Record<string, unknown> = {
    contentSafetyCustomRules: [],
  };
  applyProjectSettingsJsonExtensions(target, {
    contentSafetyCustomRules: [
      { id: 'ok', pattern: '  违禁  ', severity: 'high', enabled: true },
      { id: '', pattern: 'x', severity: 'low', enabled: true },
    ],
  });
  const rules = target.contentSafetyCustomRules as Array<{ pattern: string }>;
  assert.equal(rules.length, 1);
  assert.equal(rules[0]?.pattern, '违禁');
});

test('serializeProjectSettingsForJsonMirror always writes contentSafetyCustomRules', () => {
  const row = serializeProjectSettingsForJsonMirror({
    systemPromptText: 'sys',
    activePersonaId: null,
    chapterSummaryPromptCount: 3,
    chapterSummaryMemoryCount: 3,
    generationTemperature: 0.7,
    contentSafetyCustomRules: [{ id: 'r1', pattern: '词A', severity: 'medium', enabled: true }],
    updatedAt: new Date('2026-06-27T00:00:00.000Z'),
  });
  assert.equal(row.contentSafetyCustomRules?.length, 1);
  assert.equal(row.contentSafetyCustomRules?.[0]?.pattern, '词A');
  assert.equal(row.contentSafetyScanEnabled, true);
});

test('JSON 设置写回保留关闭自动解析的决定', () => {
  const settings = {
    systemPromptText: 'sys',
    activePersonaId: null,
    chapterSummaryPromptCount: 3,
    chapterSummaryMemoryCount: 3,
    generationTemperature: 0.7,
    parseStructuredInfoOnSave: false,
    updatedAt: new Date('2026-12-09T00:00:00.000Z'),
  };
  const row = serializeProjectSettingsForJsonMirror(settings);
  assert.equal(row.parseStructuredInfoOnSave, false);
  const extensions = pickProjectSettingsJsonExtensions(row);
  const restored: { parseStructuredInfoOnSave?: boolean } = {};
  applyProjectSettingsJsonExtensions(restored, extensions);
  assert.equal(restored.parseStructuredInfoOnSave, false);
});

test('applyProjectSettingsJsonExtensions sanitizes generation profile overrides', () => {
  const target: Record<string, unknown> = {};
  applyProjectSettingsJsonExtensions(target, {
    generationWritingModel: '  deepseek-chat  ',
    generationUtilityModel: null,
    writingGenerationTemperature: 0.95,
  });
  assert.equal(target.generationWritingModel, 'deepseek-chat');
  assert.equal(target.generationUtilityModel, null);
  assert.equal(target.writingGenerationTemperature, 0.95);
});

test('pickProjectSettingsJsonExtensions ignores null contentSafetyCustomRules', () => {
  const picked = pickProjectSettingsJsonExtensions({
    contentSafetyCustomRules: null as unknown as undefined,
    chapterOptimizeSegmentCharSize: 1000,
  });
  assert.equal('contentSafetyCustomRules' in picked, false);
  assert.equal(picked.chapterOptimizeSegmentCharSize, 1000);
});

test('pickProjectSettingsJsonExtensions keeps chapter review rules only when array', () => {
  const picked = pickProjectSettingsJsonExtensions({
    chapterReviewRules: [{ id: 'a', text: '规则', enabled: true }],
  });
  assert.equal(picked.chapterReviewRules?.length, 1);

  const ignored = pickProjectSettingsJsonExtensions({
    chapterReviewRules: null as unknown as undefined,
  });
  assert.equal('chapterReviewRules' in ignored, false);
});

test('applyProjectSettingsJsonExtensions sanitizes chapter review rules', () => {
  const target: Record<string, unknown> = {};
  applyProjectSettingsJsonExtensions(target, {
    chapterReviewRules: [
      { id: 'ok', text: '  破折号滥用要改  ', example: '  正例  ', enabled: true },
      { id: '', text: 'x', enabled: true },
      { id: 'ok', text: '重复 id', enabled: true },
    ],
  });
  const rules = target.chapterReviewRules as Array<{ id: string; text: string; example?: string }>;
  assert.equal(rules.length, 1);
  assert.equal(rules[0]?.text, '破折号滥用要改');
  assert.equal(rules[0]?.example, '正例');
});

test('serializeProjectSettingsForJsonMirror always writes sanitized chapterReviewRules', () => {
  const row = serializeProjectSettingsForJsonMirror({
    systemPromptText: 'sys',
    activePersonaId: null,
    chapterSummaryPromptCount: 3,
    chapterSummaryMemoryCount: 3,
    generationTemperature: 0.7,
    contentSafetyCustomRules: [],
    chapterReviewRules: [
      { id: 'r1', text: '规则 A', enabled: true },
      { id: '', text: '无效', enabled: true },
    ],
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.equal(row.chapterReviewRules?.length, 1);
  assert.equal(row.chapterReviewRules?.[0]?.text, '规则 A');
});
