import { createServer, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { expect, request, test } from '@playwright/test';
import {
  createRefinementFixture,
  deleteRefinementFixture,
  readChapter,
  seedChapter,
} from './support/refinement-fixture';

/**
 * Opt-in isolated integration fixture. Start API1 against an isolated PostgreSQL schema.
 * This test starts API2 after project creation against the same schema, both pointing at
 * http://127.0.0.1:$SEGMENT_REVIEW_FAKE_PORT; start Web against the first API.
 * Set SEGMENT_REVIEW_REAL_E2E=1, E2E_API_BASE_URL, SEGMENT_REVIEW_API_2,
 * SEGMENT_REVIEW_FAKE_PORT, SEGMENT_REVIEW_TEST_DATABASE_URL, E2E_EMAIL and E2E_PASSWORD.
 * Never use production data. API1 must use that same isolated DATABASE_URL.
 * Both API instances must use segmentation settings that split the seeded chapter.
 */
test('真实 API 恢复逐段、取消在途并拒绝原章冲突', async ({ page }) => {
  test.skip(
    process.env.SEGMENT_REVIEW_REAL_E2E !== '1',
    '需要两个指向隔离存储的真实 API 与测试账号'
  );
  const port = Number(process.env.SEGMENT_REVIEW_FAKE_PORT);
  const api2 = process.env.SEGMENT_REVIEW_API_2;
  const database = process.env.SEGMENT_REVIEW_TEST_DATABASE_URL;
  if (!Number.isInteger(port) || port < 1 || !api2 || !database || !process.env.E2E_API_BASE_URL)
    throw new Error('缺少隔离 API 或模拟编排器配置');
  const calls: string[] = [];
  let hangNext = false;
  let held: ServerResponse | undefined;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      if (req.url?.includes('/context')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      if (req.url !== '/api/generate') {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = JSON.parse(raw) as { templateKey?: string; prompt?: string };
      const template = body.templateKey ?? '';
      calls.push(template);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (hangNext && template === 'chapter.optimize.direct-draft') {
        hangNext = false;
        held = res;
        res.write('data: {"event":"start"}\n\n');
        return;
      }
      const count = [...(body.prompt ?? '').matchAll(/<segment index="\d+" paragraphs=/g)].length;
      const content =
        template === 'chapter.optimize.plot-context'
          ? JSON.stringify({
              chapterSynopsis: '甲乙相遇并告别。',
              segments: Array.from({ length: count }, (_, i) => ({
                segmentIndex: i + 1,
                plotChecklist: ['保留人物行动'],
              })),
            })
          : '作者可核对的中性成稿。\n<continuity-state>{"changes":[]}</continuity-state>';
      res.end(
        `data: ${JSON.stringify({ event: 'content', data: content })}\n\ndata: ${JSON.stringify({ event: 'end', completed: true, finishReason: 'stop' })}\n\n`
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const fixture = await createRefinementFixture();
  let apiProcess: ChildProcess | undefined;
  let api2Ready = false;
  const temp = await mkdtemp(path.join(tmpdir(), 'aq-review-api2-'));
  const second = await request.newContext({
    baseURL: api2,
    extraHTTPHeaders: { Authorization: `Bearer ${fixture.token}` },
  });
  const endpoint = `/api/projects/${fixture.projectId}/knowledge/chapters/1/optimize/segment-review`;
  const unwrap = <T>(body: unknown): T => {
    const value = body as { data?: T };
    return value.data === undefined ? (body as T) : value.data;
  };
  type Session = {
    id: string;
    revision: number;
    status: string;
    pending: string;
    confirmed: string[];
    stateKnown: boolean;
    segmentTotal: number;
  };
  const post = async (data: Record<string, unknown>) =>
    fixture.api.post(endpoint, { data: { clientRequestId: randomUUID(), ...data } });
  const stream = async (data: Record<string, unknown>) =>
    fixture.api.post(`${endpoint}/stream`, { data: { clientRequestId: randomUUID(), ...data } });
  const streamSession = async (response: Awaited<ReturnType<typeof stream>>): Promise<Session> => {
    expect(response.ok()).toBeTruthy();
    const events = (await response.text())
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { event: string; data?: Session });
    const end = events.find((event) => event.event === 'end');
    expect(end?.data).toBeTruthy();
    return end!.data!;
  };
  try {
    const source = Array.from(
      { length: 12 },
      (_, i) => `第${i + 1}段。${'甲走过庭院，乙在门口等待。'.repeat(250)}`
    ).join('\n\n');
    await seedChapter(fixture, source);
    await page.addInitScript((token) => localStorage.setItem('token', token), fixture.token);
    // Forward browser API traffic to the isolated real API1 regardless of Vite proxy defaults.
    await page.route('**/api/**', async (route) => {
      const incoming = new URL(route.request().url());
      const target = new URL(incoming.pathname + incoming.search, process.env.E2E_API_BASE_URL!);
      const response = await route.fetch({ url: target.toString() });
      await route.fulfill({ response });
    });
    await page.goto(`/projects/${fixture.projectId}/chapters`);
    await page
      .getByRole('button', { name: /章节优化|文笔优化/ })
      .first()
      .click();
    const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
    await dialog.getByRole('button', { name: '直接改写', exact: true }).click();
    await dialog.getByRole('radio', { name: '逐段确认', exact: true }).check();
    await dialog.getByLabel('文笔优化要求').fill('保持情节并收紧节奏');
    await dialog.getByRole('button', { name: '开始逐段确认' }).click();
    await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue(/作者可核对/);
    await expect(dialog.locator('.original-text')).toContainText('第1段。');
    const firstResponse = await fixture.api.get(endpoint);
    expect(firstResponse.ok(), `恢复接口应返回成功，实际 HTTP ${firstResponse.status()}`).toBe(
      true
    );
    const first = unwrap<Session>(await firstResponse.json());
    expect(first.segmentTotal).toBeGreaterThan(1);
    expect(calls.filter((c) => c === 'chapter.optimize.plot-context')).toHaveLength(1);
    expect(calls.filter((c) => c === 'chapter.optimize.direct-draft')).toHaveLength(1);
    await page.reload();
    await page
      .getByRole('button', { name: /章节优化|文笔优化/ })
      .first()
      .click();
    await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue(/作者可核对/);
    await expect(dialog.locator('.original-text')).toContainText('第1段。');
    const apiRoot = path.resolve(import.meta.dirname, '../../../services/api');
    const apiPort = Number(new URL(api2).port);
    if (!Number.isInteger(apiPort) || apiPort < 1 || new URL(api2).hostname !== '127.0.0.1')
      throw new Error('第二 API 必须是隔离本地端口');
    const bootstrap = `process.chdir(${JSON.stringify(temp)});const {NestFactory}=require('@nestjs/core');const {AppModule}=require('./dist/app.module');const {ResponseInterceptor}=require('./dist/interceptors/response.interceptor');const {HttpExceptionFilter}=require('./dist/filters/http-exception.filter');void (async()=>{const app=await NestFactory.create(AppModule,{logger:['error','warn']});app.enableCors();app.useBodyParser('json',{limit:'25mb'});app.useGlobalInterceptors(new ResponseInterceptor());app.useGlobalFilters(new HttpExceptionFilter());await app.listen(${apiPort},'127.0.0.1');})().catch(e=>{console.error(e);process.exitCode=1});`;
    const logPath = path.join(temp, 'api2-stderr.log');
    const log = createWriteStream(logPath);
    apiProcess = spawn(process.execPath, ['--eval', bootstrap], {
      cwd: apiRoot,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        DATABASE_URL: database,
        RAG_ORCHESTRATOR_URL: `http://127.0.0.1:${port}`,
      },
    });
    apiProcess.stderr?.pipe(log);
    await expect
      .poll(
        async () => {
          if (apiProcess?.exitCode !== null)
            throw new Error(`隔离 API2 启动失败，日志: ${logPath}`);
          try {
            return (await second.get('/')).ok();
          } catch {
            return false;
          }
        },
        { timeout: 30000 }
      )
      .toBe(true);
    api2Ready = true;
    const restored = unwrap<Session>(await (await second.get(endpoint)).json());
    expect(restored.id).toBe(first.id);
    expect(restored.pending).toBe(first.pending);
    expect(calls.filter((c) => c === 'chapter.optimize.direct-draft')).toHaveLength(1);
    hangNext = true;
    const pending = stream({
      action: 'continue',
      sessionId: restored.id,
      revision: restored.revision,
      expectedIndex: restored.confirmed.length,
      text: restored.pending,
      changes: [],
      stateUnknown: !restored.stateKnown,
    });
    await expect.poll(() => Boolean(held)).toBe(true);
    const inFlight = unwrap<Session>(await (await second.get(endpoint)).json());
    const cancelled = await post({
      action: 'cancel',
      sessionId: inFlight.id,
      revision: inFlight.revision,
    });
    expect(cancelled.ok()).toBeTruthy();
    held?.end(
      `data: ${JSON.stringify({ event: 'content', data: '迟到正文' })}\n\ndata: {"event":"end","completed":true,"finishReason":"stop"}\n\n`
    );
    await pending.catch(() => undefined);
    const after = unwrap<Session>(await (await second.get(endpoint)).json());
    expect(after?.status === 'cancelled' || after === null).toBeTruthy();
    expect(calls.filter((c) => c === 'chapter.optimize.plot-context')).toHaveLength(1);
    // A separate run completes before a concurrent chapter edit. The apply must not overwrite it.
    const start = await stream({ action: 'start', instruction: '保持情节' });
    let current = await streamSession(start);
    while (current.status !== 'complete') {
      const next = await stream({
        action: 'continue',
        sessionId: current.id,
        revision: current.revision,
        expectedIndex: current.confirmed.length,
        text: current.pending,
        changes: [],
        stateUnknown: !current.stateKnown,
      });
      current = await streamSession(next);
    }
    await seedChapter(fixture, `${source}\n\n另一窗口的新正文`);
    const before = await readChapter(fixture);
    const conflict = await post({
      action: 'apply',
      sessionId: current.id,
      revision: current.revision,
      text: current.confirmed.join('\n\n'),
    });
    expect(conflict.status()).toBe(409);
    expect((await readChapter(fixture)).content).toBe(before.content);
  } finally {
    held?.destroy();
    await second.dispose();
    if (apiProcess && apiProcess.exitCode === null) {
      apiProcess.kill();
      await new Promise<void>((resolve) => apiProcess!.once('exit', () => resolve()));
    }
    if (api2Ready) await rm(temp, { recursive: true, force: true });
    await deleteRefinementFixture(fixture);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
