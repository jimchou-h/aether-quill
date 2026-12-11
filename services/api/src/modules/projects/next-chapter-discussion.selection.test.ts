import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NextChapterDiscussionService,
  type NextChapterDiscussionGateway,
  type NextChapterDiscussionProjectsPort,
} from './next-chapter-discussion.service';

test('两条入口仅使用请求快照中的参考章，空选与旧请求默认不同', async () => {
  const chapters = [12, 118, 119].map((chapterNo) => ({
    chapterNo,
    title: `章${chapterNo}`,
    content: `正文${chapterNo}`,
    summary: `情节：故事${chapterNo}\n人物：人物${chapterNo}\n未收线：线索${chapterNo}`,
  }));
  const port: NextChapterDiscussionProjectsPort = {
    checkAccess() {},
    getChapters: () => chapters,
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 99,
    resolveProjectSystemPromptText: () => '',
    getRagOrchestratorUrl: () => '',
    adoptDiscussionOutline: () => true,
    retrieveDiscussionEntryHits: async () => {
      throw new Error('不应自动召回');
    },
  };
  const captured: Array<{ prompt: string; context: Record<string, unknown> }> = [];
  const gateway: NextChapterDiscussionGateway = {
    async generateText(input) {
      captured.push(input);
      return {
        ok: true,
        text: '本章延续线索12',
        traceId: '1',
        referenceChapters: input.context.discussionChapterReport as never,
      };
    },
    async streamGeneration(input) {
      captured.push(input);
      return {
        ok: true,
        text: '完成',
        traceId: '2',
        completed: true,
        referenceChapters: input.context.discussionChapterReport as never,
      };
    },
  };
  const service = new NextChapterDiscussionService(port, gateway);
  const base = { projectId: 'p', userId: 'u', targetChapterNo: 120, question: '第12章如何？' };
  const events: Record<string, unknown>[] = [];
  await service.streamDiscussion({
    ...base,
    referenceChapterNos: [119, 12, 12, 118],
    sse: {
      writeEvent: (event) => events.push(event) > 0,
      isAborted: () => false,
      abortSignal: new AbortController().signal,
    },
  });
  const outline = await service.organizeOutline({
    ...base,
    referenceChapterNos: [119, 118],
    history: [
      { role: 'user', content: base.question },
      { role: 'assistant', content: '这是上一轮回复。' },
    ],
  });
  assert.match(captured[0]!.prompt, /正文119/);
  assert.match(captured[0]!.prompt, /线索12/);
  assert.match(captured[0]!.prompt, /线索118/);
  assert.doesNotMatch(captured[1]!.prompt, /线索12(?!\d)/);
  assert.equal(captured[1]!.prompt.split(base.question).length - 1, 1);
  assert.match(captured[1]!.prompt, /这是上一轮回复/);
  assert.deepEqual(
    (
      events.find((event) => event.event === 'end')?.referenceChapters as Array<{
        chapterNo: number;
      }>
    ).map((item) => item.chapterNo),
    [119, 12, 118]
  );
  assert.deepEqual(
    outline.referenceChapters?.map((item) => item.chapterNo),
    [119, 118]
  );
  const withSource = await service.organizeOutline({ ...base, referenceChapterNos: [12] });
  assert.equal(withSource.evidenceRefs[0]?.chapterNo, 12);
  await service.organizeOutline({ ...base, referenceChapterNos: [] });
  assert.doesNotMatch(captured[3]!.prompt, /正文119|线索119|线索12/);
  await service.organizeOutline(base);
  assert.match(captured[4]!.prompt, /正文119/);
});

test('过期摘要降级为当前摘录，失效章与预算省略不泄露内容', async () => {
  const chapters = [
    {
      chapterNo: 1,
      title: '旧章',
      content: '当前正文',
      summary: '过期秘密',
      contentHash: 'new',
      summaryContentVersion: 'old',
    },
    { chapterNo: 2, title: '长章', content: '尾', summary: '长'.repeat(6000) },
    { chapterNo: 3, title: '末章', content: '尾', summary: '摘要' },
    { chapterNo: 4, title: '未选上一章', content: '尾', summary: '摘要' },
  ];
  const port: NextChapterDiscussionProjectsPort = {
    checkAccess() {},
    getChapters: () => chapters,
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 3,
    resolveProjectSystemPromptText: () => '',
    getRagOrchestratorUrl: () => '',
    adoptDiscussionOutline: () => true,
  };
  let prompt = '';
  const gateway: NextChapterDiscussionGateway = {
    async generateText(input) {
      prompt = input.prompt;
      return {
        ok: true,
        text: '大纲',
        traceId: '1',
        referenceChapters: input.context.discussionChapterReport as never,
      };
    },
    async streamGeneration() {
      throw new Error('unused');
    },
  };
  const result = await new NextChapterDiscussionService(port, gateway).organizeOutline({
    projectId: 'p',
    userId: 'u',
    targetChapterNo: 5,
    question: '继续',
    referenceChapterNos: [1, 2, 3, 999],
  });
  assert.match(prompt, /当前正文/);
  assert.doesNotMatch(prompt, /过期秘密|末章/);
  assert.deepEqual(
    result.referenceChapters?.map((item) => [item.chapterNo, item.status, item.reason]),
    [
      [1, 'included', 'excerpt'],
      [2, 'partial', 'budget'],
      [3, 'excluded', 'budget'],
      [999, 'excluded', 'unavailable'],
    ]
  );
  assert.equal(result.referenceChapters?.[3]?.title, undefined);
  assert.equal(result.referenceChapters?.[0]?.summaryStatus, 'stale');
});

test('预算优先已勾选上一章，历史方向只作为备注且本轮问题优先', async () => {
  const chapters = [
    { chapterNo: 12, title: '十二', content: '正文十二', summary: '长'.repeat(6000) },
    { chapterNo: 119, title: '上一章', content: '上一章结尾', summary: '情节：上一章摘要' },
  ];
  const port: NextChapterDiscussionProjectsPort = {
    checkAccess() {},
    getChapters: () => chapters,
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 0,
    resolveProjectSystemPromptText: () => '',
    getRagOrchestratorUrl: () => '',
    adoptDiscussionOutline: () => true,
  };
  const captured: string[] = [];
  const gateway: NextChapterDiscussionGateway = {
    async generateText(input) {
      captured.push(input.prompt);
      return {
        ok: true,
        text: '大纲',
        traceId: '1',
        referenceChapters: input.context.discussionChapterReport as never,
      };
    },
    async streamGeneration(input) {
      captured.push(input.prompt);
      return {
        ok: true,
        text: '回答',
        traceId: '2',
        completed: true,
        referenceChapters: input.context.discussionChapterReport as never,
      };
    },
  };
  const service = new NextChapterDiscussionService(port, gateway);
  const input = {
    projectId: 'p',
    userId: 'u',
    targetChapterNo: 120,
    question: '改聊周鸣',
    selectedDirection: '旧方向：蓝铜钥匙',
    referenceChapterNos: [12, 119],
  };
  const events: Record<string, unknown>[] = [];
  await service.streamDiscussion({
    ...input,
    sse: {
      writeEvent: (event) => events.push(event) > 0,
      isAborted: () => false,
      abortSignal: new AbortController().signal,
    },
  });
  const result = await service.organizeOutline(input);
  for (const prompt of captured) {
    assert.match(prompt, /上一章结尾/);
    assert.match(prompt, /上一章摘要/);
  }
  assert.match(captured[0]!, /【历史方向备注】（仅供参考；本轮问题优先）\n旧方向：蓝铜钥匙/);
  assert.doesNotMatch(captured[0]!, /【已选方向】/);
  assert.doesNotMatch(captured[1]!, /旧方向：蓝铜钥匙/);
  assert.equal(captured[1]!.split(input.question).length - 1, 1);
  assert.deepEqual(
    result.referenceChapters?.map((item) => [item.chapterNo, item.status]),
    [
      [119, 'included'],
      [12, 'partial'],
    ]
  );
  const end = events.find((event) => event.event === 'end');
  assert.deepEqual(end?.referenceChapters, result.referenceChapters);
  await service.organizeOutline({ ...input, referenceChapterNos: [12] });
  assert.doesNotMatch(captured[2]!, /上一章结尾|上一章摘要/);
});
