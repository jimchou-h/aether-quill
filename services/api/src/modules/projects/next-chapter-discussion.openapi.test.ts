import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = path.resolve(__dirname, '../../../../..');
const openapi = readFileSync(path.resolve(root, 'openapi/openapi.yaml'), 'utf8');
const streamPath = readFileSync(
  path.resolve(root, 'openapi/paths/projects/next-chapter-discussion-stream.yaml'),
  'utf8'
);
const summaryPath = readFileSync(
  path.resolve(root, 'openapi/paths/projects/chapter-summary-manual.yaml'),
  'utf8'
);
const draftPath = readFileSync(
  path.resolve(root, 'openapi/paths/drafts/generate-draft.yaml'),
  'utf8'
);

describe('下一章讨论 OpenAPI 合同', () => {
  it('注册讨论目标、流、整理、采纳与人工摘要路径', () => {
    for (const path of [
      '/api/projects/{id}/next-chapter-discussion/target',
      '/api/projects/{id}/next-chapter-discussion/stream',
      '/api/projects/{id}/next-chapter-discussion/outline',
      '/api/projects/{id}/next-chapter-discussion/adopt',
      '/api/projects/{id}/knowledge/chapters/{chapterNo}/summary',
    ]) {
      assert.match(openapi, new RegExp(path.replace(/[{}]/g, '\\$&')));
    }
  });

  it('讨论流声明 SSE、失败标记与本轮历史/方向字段', () => {
    assert.match(streamPath, /text\/event-stream/);
    assert.match(streamPath, /end\.completed=false/);
    assert.match(openapi, /NextChapterDiscussionRequest:/);
    assert.match(openapi, /selectedDirection:/);
    assert.match(openapi, /incomplete:/);
  });

  it('人工摘要声明版本冲突与三行模板', () => {
    assert.match(summaryPath, /expectedVersion/);
    assert.match(summaryPath, /1307/);
    assert.match(openapi, /UpdateChapterSummaryResult:/);
  });

  it('章节保存合同声明 createOnly 新章保护', () => {
    const chapterUpsertPath = path.resolve(root, 'openapi/paths/projects/chapter-upsert.yaml');
    assert.match(readFileSync(chapterUpsertPath, 'utf8'), /createOnly/);
    assert.match(readFileSync(chapterUpsertPath, 'utf8'), /1307/);
  });

  it('正文草稿合同声明讨论来源引用字段', () => {
    assert.match(draftPath, /discussionSources/);
  });
});
