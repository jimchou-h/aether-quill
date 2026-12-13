/**
 * 讨论进入正文的完整作者路径回归：真实 HTTP 请求 → 实际异常过滤器 →
 * 项目 API 统一复核 → 编排器收到的最终模型材料。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  chapterOutlineFingerprint,
  chapterSummaryFingerprint,
  type DiscussionEvidenceRef,
} from '@aether-quill/config';
import { HttpExceptionFilter } from '../../filters/http-exception.filter';
import { NextChapterDiscussionController } from './next-chapter-discussion.controller';
import {
  NextChapterDiscussionService,
  type NextChapterDiscussionGateway,
  type NextChapterDiscussionProjectsPort,
} from './next-chapter-discussion.service';

const SUMMARY_12 = [
  '情节：沈砚在旧仓库找到蓝铜钥匙，却没能打开铜门。',
  '人物：沈砚（受伤）；阿蘅（沉默）。',
  '未收线：蓝铜钥匙只能在水落时开启；门后刻痕尚未破译。',
].join('\n');

const ADOPTED_OUTLINE = '本章用蓝铜钥匙打开铜门。';

interface CapturedDraft {
  discussionSources: DiscussionEvidenceRef[];
  confirmedOutlineText: string;
  task?: { chapterNo?: number };
}

let upstream: http.Server;
let upstreamUrl = '';
let captured: CapturedDraft | null = null;
let appServer: http.Server;
let appUrl = '';
let chapters: Array<{
  chapterNo: number;
  title: string;
  content: string;
  summary: string;
  contentHash?: string;
  updatedAt: Date;
}> = makeChapters();
let adoptedRefs: DiscussionEvidenceRef[] = [keyRef()];

function makeChapters() {
  return [
    {
      chapterNo: 1,
      title: '第1章',
      content: '旧仓库正文：沈砚摸到蓝铜钥匙，想起它只能在水落时开启；门后刻痕尚未破译。',
      summary: SUMMARY_12,
      contentHash: 'body-v1',
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    },
  ];
}

function keyRef(): DiscussionEvidenceRef {
  return {
    chapterNo: 1,
    field: 'openThreads',
    kind: 'open_thread',
    fingerprint: chapterSummaryFingerprint(SUMMARY_12),
    hits: ['蓝铜钥匙只能在水落时开启'],
    contentVersion: 'body-v1',
    outlineDigest: chapterOutlineFingerprint(ADOPTED_OUTLINE),
  };
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

async function close(server: http.Server | undefined): Promise<void> {
  if (!server) {
    return;
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function buildController(): NextChapterDiscussionController {
  const port: NextChapterDiscussionProjectsPort = {
    checkAccess: () => undefined,
    getChapters: () => chapters,
    getOutlineSummary: () => '',
    getChapterSummaryMemoryCount: () => 3,
    getWorkbenchDiscussionState: () => ({
      narrativeSummary: ADOPTED_OUTLINE,
      goal: '本章用蓝铜钥匙打开铜门',
      discussionEvidenceRefs: adoptedRefs,
    }),
    resolveProjectSystemPromptText: () => '',
    getRagOrchestratorUrl: () => upstreamUrl,
    retrieveDiscussionEntryHits: async (_projectId, query) => {
      const text = query.includes('刻痕')
        ? '门后刻痕尚未破译'
        : query.includes('钥匙') || query.includes('落潮')
          ? '蓝铜钥匙只能在水落时开启'
          : '';
      return text
        ? [
            {
              chapterNo: 1,
              kind: 'open_thread' as const,
              field: 'openThreads' as const,
              text,
              fingerprint: chapterSummaryFingerprint(SUMMARY_12),
              score: 0.8,
            },
          ]
        : [];
    },
    adoptDiscussionOutline: () => true,
  };
  const discussion = new NextChapterDiscussionService(port, {} as NextChapterDiscussionGateway);
  const projects = {
    checkAccess: port.checkAccess,
    syncDiscussionDraftContext: async () => undefined,
  };
  return new NextChapterDiscussionController(discussion, projects as never, {
    updateManualSummary: async () => {
      throw new Error('not used');
    },
  });
}

async function postDraftWith(
  outline: string,
  overrides: Record<string, unknown> = {}
): Promise<{ status: number; body: string }> {
  const response = await fetch(`${appUrl}/api/projects/p1/discussion/generate-draft/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      task: { chapterNo: 2, goal: outline },
      confirmedOutlineText: outline,
      discussionSources: [keyRef()],
      ...overrides,
    }),
  });
  return { status: response.status, body: await response.text() };
}

async function postDraft(outline: string): Promise<{ status: number; body: string }> {
  return postDraftWith(outline);
}

before(async () => {
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const payload = JSON.parse(raw || '{}') as CapturedDraft;
      captured = {
        discussionSources: payload.discussionSources ?? [],
        confirmedOutlineText: payload.confirmedOutlineText ?? '',
        task: { chapterNo: Number(payload.task?.chapterNo) },
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"event":"start"}\n\n');
      res.end('data: {"event":"done"}\n\n');
    });
  });
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}`;

  const controller = buildController();
  appServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/api/projects/')) {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const id = req.url!.split('/')[3] ?? 'p1';
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      const authed = req as typeof req & { user?: { userId: string } };
      authed.user = { userId: 'u1' };
      void controller
        .generateDraftFromDiscussion(id, body as never, authed as never, res as never)
        .catch((error: unknown) => {
          const jsonResponse = {
            status(code: number) {
              res.statusCode = code;
              return this;
            },
            json(payload: unknown) {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(payload));
              return this;
            },
          };
          new HttpExceptionFilter().catch(error, {
            switchToHttp: () => ({ getResponse: () => jsonResponse }),
          } as never);
        });
    });
  });
  await listen(appServer);
  appUrl = `http://127.0.0.1:${(appServer!.address() as { port: number }).port}`;
});

after(async () => {
  await close(appServer);
  await close(upstream);
});

describe('讨论进入正文的完整作者路径', () => {
  it('大纲未变时复用已核实依据，并到达编排器输入', async () => {
    captured = null;
    const result = await postDraft(ADOPTED_OUTLINE);
    assert.equal(result.status, 200);
    assert.match(result.body, /"event":"done"/);
    const snap = captured!;
    assert.equal(snap.task?.chapterNo, 2);
    assert.equal(snap.discussionSources.length, 1);
    assert.match(snap.discussionSources[0]?.hits[0] ?? '', /蓝铜钥匙/);
  });

  it('换写法但仍要用钥匙时按最终大纲重新召回', async () => {
    captured = null;
    const result = await postDraft('本章让落潮后的机关打开水闸。');
    assert.equal(result.status, 200);
    const snap = captured!;
    assert.equal(snap.confirmedOutlineText, '本章让落潮后的机关打开水闸。');
    assert.equal(snap.discussionSources.length, 1);
    assert.match(snap.discussionSources[0]?.hits[0] ?? '', /蓝铜钥匙/);
  });

  it('最终大纲换成新线索时不被采纳时的旧方向挤占', async () => {
    captured = null;
    const result = await postDraft('本章破译门后刻痕。');
    assert.equal(result.status, 200);
    const snap = captured!;
    assert.equal(snap.discussionSources.length, 1);
    assert.match(snap.discussionSources[0]?.hits[0] ?? '', /门后刻痕/);
    assert.doesNotMatch(JSON.stringify(snap), /蓝铜钥匙只能在水落时开启/);
  });

  it('改走侧门时不再带入钥匙依据', async () => {
    captured = null;
    const result = await postDraft('本章改从侧门离开。');
    assert.equal(result.status, 200);
    assert.equal(captured!.discussionSources.length, 0);
  });

  it('草案没有引用但大纲改写时仍按最终大纲召回线索', async () => {
    captured = null;
    const previousRefs = adoptedRefs;
    adoptedRefs = [];
    try {
      const result = await postDraftWith('本章让落潮后的机关打开水闸。', {
        discussionSources: [],
      });
      assert.equal(result.status, 200);
      const snap = captured!;
      assert.equal(snap.discussionSources.length, 1);
      assert.match(snap.discussionSources[0]?.hits[0] ?? '', /蓝铜钥匙/);
    } finally {
      adoptedRefs = previousRefs;
    }
  });

  it('旧章正文改写而摘要未同步时，旧线索不进入最终模型输入', async () => {
    captured = null;
    const previousChapters = chapters;
    chapters = [
      {
        ...makeChapters()[0]!,
        content: '沈砚把蓝铜钥匙折断后丢进河里，铜门仍关着。',
        contentHash: 'body-v2',
      },
    ];
    try {
      const result = await postDraft('本章用蓝铜钥匙打开铜门。');
      assert.equal(result.status, 200);
      assert.match(result.body, /"event":"sources_changed"/);
      const snap = captured!;
      assert.equal(snap.discussionSources.length, 0);
      assert.doesNotMatch(JSON.stringify(snap), /水落时开启/);
    } finally {
      chapters = previousChapters;
    }
  });

  it('目标章被另一操作保存时，实际 HTTP 响应保留冲突标识', async () => {
    chapters = [
      ...makeChapters(),
      {
        chapterNo: 2,
        title: '第2章',
        content: '已被保存',
        summary: '',
        updatedAt: new Date(),
      },
    ];
    const response = await fetch(`${appUrl}/api/projects/p1/discussion/generate-draft/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task: { chapterNo: 2 },
        confirmedOutlineText: ADOPTED_OUTLINE,
        discussionSources: [keyRef()],
      }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: string; code?: number };
    assert.equal(body.error, 'WORKBENCH_TARGET_CONFLICT');
    assert.equal(body.code, 1309);
    chapters = makeChapters();
  });
});
