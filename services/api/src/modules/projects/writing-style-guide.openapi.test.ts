import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const OPENAPI_ROOT = path.resolve(__dirname, '../../../../../openapi/openapi.yaml');

function readOpenApi(): string {
  return readFileSync(OPENAPI_ROOT, 'utf8');
}

test('openapi registers the writing style guide endpoints', () => {
  const text = readOpenApi();
  assert.ok(text.includes('/api/projects/{id}/writing-style-guide:'));
  assert.ok(text.includes('/api/projects/{id}/writing-style-guide/extract:'));
  assert.ok(text.includes("$ref: './paths/projects/writing-style-guide.yaml'"));
  assert.ok(text.includes("$ref: './paths/projects/writing-style-guide-extract.yaml'"));
});

test('openapi schemas expose the guide version, evidence and extract result', () => {
  const text = readOpenApi();
  for (const marker of [
    'WritingStyleGuideScope:',
    'WritingStyleGuideEvidence:',
    'WritingStyleGuideEntry:',
    'ProjectWritingStyleGuide:',
    'WritingStyleGuideUpdate:',
    'WritingStyleGuideExtractRequest:',
    'WritingStyleGuideSuggestion:',
    'WritingStyleGuideExtractResult:',
  ]) {
    assert.ok(text.includes(marker), `openapi.yaml 缺少 ${marker}`);
  }
  assert.ok(text.includes('baseVersion'));
  assert.ok(text.includes('contentHash'));
  assert.ok(text.includes('unverified'));
});

test('project settings contract includes the confirmed guide', () => {
  const text = readOpenApi();
  const settingsBlock = text.slice(
    text.indexOf('    ProjectSettings:'),
    text.indexOf('    ProjectSettingsUpdate:')
  );
  assert.match(settingsBlock, /required:[\s\S]*- writingStyleGuide/);
  assert.match(settingsBlock, /writingStyleGuide:[\s\S]*ProjectWritingStyleGuide/);
});

test('guide updates cap entries at twenty while reads keep legacy over-limit guides', () => {
  const text = readOpenApi();
  const guideBlock = text.slice(
    text.indexOf('    ProjectWritingStyleGuide:'),
    text.indexOf('    WritingStyleGuideUpdate:')
  );
  const updateBlock = text.slice(
    text.indexOf('    WritingStyleGuideUpdate:'),
    text.indexOf('    WritingStyleGuideExtractRequest:')
  );
  assert.doesNotMatch(guideBlock, /maxItems: 20/);
  assert.match(guideBlock, /历史指南可能超过 20 条/);
  assert.match(updateBlock, /entries:[\s\S]*maxItems: 20/);
  assert.doesNotMatch(text, /maxItems: 30/);
});
