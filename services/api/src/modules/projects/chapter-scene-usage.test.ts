import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import axios from 'axios';
import { ProjectsService } from './projects.service';

test('按场正文、检查和点句修复共享操作并按实际阶段归属', async () => {
  const projectId = 'p';
  const sourceText = '前文原样。选区正文。后文原样。';
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  Object.assign(service, {
    knowledgeStore: new Map([
      [
        projectId,
        {
          chapters: [
            {
              chapterNo: 1,
              title: '章',
              content: sourceText,
              summary: '',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
    ]),
    settingsStore: new Map([[projectId, {}]]),
    personasStore: new Map([[projectId, []]]),
    getProjectOrThrow: () => ({ id: projectId }),
    ensureProjectState: () => {},
    checkAccess: (id: string, user: string) => {
      if (id !== 'p' || user !== 'author') throw new Error('无权限');
    },
    syncProjectContextToOrchestrator: async () => {},
  });
  const original = axios.post;
  const calls: Record<string, unknown>[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  axios.post = (async (
    _url: string,
    body: Record<string, unknown>,
    options: { signal?: AbortSignal }
  ) => {
    calls.push(body);
    signals.push(options.signal);
    const data = body.phase === 'scene-review' ? '{"items":[]}' : '成稿';
    return {
      data: Readable.from([
        `data: ${JSON.stringify({ event: 'content', data })}\n\ndata: ${JSON.stringify({ event: 'end', traceId: 'trace' })}\n\n`,
      ]),
    };
  }) as typeof axios.post;
  const callbacks = {
    onStart: () => {},
    onContent: () => {},
    onEnd: () => {},
    onError: (message: string) => {
      throw new Error(message);
    },
  };
  const operationId = '123e4567-e89b-42d3-a456-426614174000';
  const active = new AbortController();
  try {
    await service.optimizeChapterWorkbenchDraftStream(
      projectId,
      1,
      {
        operationId,
        instruction: '整理',
        profile: 'prose',
        startOffset: 5,
        endOffset: 10,
        sourceText,
        baseUpdatedAt: '2026-01-01T00:00:00.000Z',
      },
      undefined,
      callbacks,
      active.signal
    );
    assert.equal(signals[0], active.signal);
    await service.optimizeChapterWorkbenchReview(
      projectId,
      1,
      { operationId, profile: 'prose', rangeText: '成稿' },
      undefined
    );
    await service.optimizeChapterWorkbenchFixSpanStream(
      projectId,
      1,
      { operationId, profile: 'prose', spanText: '成稿', instruction: '修复' },
      undefined,
      callbacks
    );
    await assert.rejects(
      () =>
        service.optimizeChapterWorkbenchReview(
          projectId,
          1,
          { operationId: '书稿正文', profile: 'prose', rangeText: '成稿' },
          'author'
        ),
      /operationId/
    );
    await assert.rejects(
      () =>
        service.optimizeChapterWorkbenchReview(
          'other-project',
          1,
          { operationId, profile: 'prose', rangeText: '成稿' },
          'author'
        ),
      /无权限/
    );
    const aborted = new AbortController();
    aborted.abort();
    await service.optimizeChapterWorkbenchDraftStream(
      projectId,
      1,
      {
        operationId: '123e4567-e89b-42d3-a456-426614174001',
        instruction: '整理',
        profile: 'prose',
        startOffset: 5,
        endOffset: 10,
        sourceText,
        baseUpdatedAt: '2026-01-01T00:00:00.000Z',
      },
      undefined,
      callbacks,
      aborted.signal
    );
    assert.equal(calls.length, 3);
    assert.equal((calls[0]!.context as { segmentIndex: number }).segmentIndex, 0);
    assert.equal(
      (
        service as unknown as {
          knowledgeStore: Map<string, { chapters: Array<{ content: string }> }>;
        }
      ).knowledgeStore.get(projectId)?.chapters[0]?.content,
      sourceText
    );
    assert.deepEqual(
      calls.map((call) => call.phase),
      ['scene-draft', 'scene-review', 'scene-fix-span']
    );
    for (const call of calls) {
      assert.equal(call.operationId, operationId);
      assert.equal(call.operationType, 'scene-draft');
      assert.equal((call.context as { chapterNo: number }).chapterNo, 1);
    }
  } finally {
    axios.post = original;
  }
});
