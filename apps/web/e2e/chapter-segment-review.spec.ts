import { expect, test } from '@playwright/test';

const sse = (data: Record<string, unknown>) => ({
  contentType: 'text/event-stream',
  body: [
    {
      event: 'segment_start',
      pendingOriginal: data.pendingOriginal ?? '第一段',
      segmentIndex: (data.confirmed as string[] | undefined)?.length ? 2 : 1,
      segmentTotal: 2,
      operationId: 'op',
    },
    { event: 'content', data: data.pending },
    { event: 'end', data },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join(''),
});

test('首段等待期间可以取消，重新开始后逐段改写在确认后才请求下一段', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const projectId = 'segment-review-fixture';
  const base = `**/api/projects/${projectId}`;
  const actions: string[] = [];
  const startIds: string[] = [];
  let releaseFirstStart!: () => void;
  let releaseCancel!: () => void;
  const heldStart = new Promise<void>((resolve) => (releaseFirstStart = resolve));
  const heldCancel = new Promise<void>((resolve) => (releaseCancel = resolve));
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
  await page.addInitScript(() => {
    localStorage.setItem('token', 'fixture');
    const originalFetch = window.fetch;
    let releaseEnd: (() => void) | undefined;
    (window as typeof window & { releaseSegmentEnd?: () => void }).releaseSegmentEnd = () =>
      releaseEnd?.();
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (
        !url.endsWith('/segment-review/stream') ||
        typeof init?.body !== 'string' ||
        JSON.parse(init.body).action !== 'continue'
      )
        return response;
      const frames = (await response.text()).split('\n\n').filter(Boolean);
      const endFrame = frames.find((frame) => frame.includes('"event":"end"'))!;
      const earlierFrames = frames.filter((frame) => frame !== endFrame).join('\n\n') + '\n\n';
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(earlierFrames));
          await new Promise<void>((resolve) => {
            releaseEnd = resolve;
          });
          controller.enqueue(encoder.encode(endFrame + '\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: response.status, headers: response.headers });
    };
  });
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '测试' },
          settings: {},
          personas: [],
          knowledge: {
            outlineSummary: '',
            chapters: [
              {
                chapterNo: 1,
                title: '第一章',
                content: '第一段\n\n第二段',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(
    `${base}/knowledge/chapters/1/optimize/segment-review{,/stream}`,
    async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({ json: { code: 0, data: null } });
      const body = route.request().postDataJSON() as {
        action: string;
        clientRequestId: string;
        startRequestId?: string;
        sessionId?: string;
        revision?: number;
        text?: string;
        expectedIndex?: number;
        changes?: Array<{ value: string }>;
      };
      actions.push(body.action);
      if (body.action === 'start') {
        startIds.push(body.clientRequestId);
        if (startIds.length === 1) {
          await heldStart;
          return route.fulfill(
            sse({ id: 'old-session', status: 'waiting', confirmed: [], pending: '迟到的首段' })
          );
        }
      }
      if (body.action === 'cancel-start') {
        expect(body.startRequestId).toBe(startIds[0]);
        expect(body.sessionId).toBeUndefined();
        expect(body.revision).toBeUndefined();
        await heldCancel;
        return route.fulfill({
          json: { code: 0, data: { id: 'old-session', status: 'cancelled' } },
        });
      }
      if (body.action === 'continue') {
        expect(body.text).toBe('钥匙仍在周衡手里');
        expect(body.expectedIndex).toBe(0);
        expect(body.changes?.[0]?.value).toBe('周衡');
      }
      return route.fulfill(
        sse(
          body.action === 'start'
            ? {
                id: 'session',
                confirmed: [],
                pending: '钥匙仍在周衡手里',
                pendingOriginal: '第一段',
                segmentTotal: 2,
                changes: [
                  { subject: '钥匙', field: 'holder', value: '林岚', evidence: '钥匙仍在周衡手里' },
                ],
                stateKnown: true,
              }
            : {
                id: 'session',
                confirmed: ['钥匙仍在周衡手里'],
                pending: '第二段成稿',
                pendingOriginal: '第二段',
                segmentTotal: 2,
                changes: [],
                stateKnown: true,
              }
        )
      );
    }
  );
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('tab').filter({ hasText: '第一章' }).click();
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await dialog.getByRole('button', { name: '直接改写', exact: true }).click();
  const continuous = dialog.getByRole('radio', { name: '连续生成', exact: true });
  const review = dialog.getByRole('radio', { name: '逐段确认', exact: true });
  await expect(continuous).toBeChecked();
  await expect(review).not.toBeChecked();
  await continuous.press('ArrowRight');
  await expect(review).toBeChecked();
  await dialog.getByLabel('文笔优化要求').fill('收紧节奏');
  const start = dialog.getByRole('button', { name: '开始逐段确认' });
  await start.click();
  const progressPanel = dialog.locator('.ai-task-progress');
  await expect(progressPanel).toHaveCount(1);
  await expect(progressPanel).toContainText('正在准备上下文并生成第一段');
  await dialog.getByRole('button', { name: '原文', exact: true }).click();
  await expect(dialog.locator('.original-text')).toBeVisible();
  await dialog.getByRole('button', { name: '成稿', exact: true }).click();
  await expect(dialog.locator('.draft-stream-preview')).toBeVisible();
  const firstResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/optimize/segment-review/stream') &&
      response.request().method() === 'POST' &&
      response.request().postDataJSON().action === 'start'
  );
  await progressPanel.getByRole('button', { name: '中断', exact: true }).click();
  await expect(progressPanel.getByRole('button', { name: '中断', exact: true })).toHaveCount(0);
  releaseFirstStart();
  await (await firstResponse).finished();
  await expect(dialog.getByText('迟到的首段')).toHaveCount(0);
  await expect(progressPanel).toContainText('正在取消逐段改写');
  releaseCancel();
  await expect(dialog.getByText('已取消逐段改写', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('文笔优化要求')).toHaveValue('收紧节奏');
  await start.click();
  await expect(dialog.getByText('第 1 段待确认', { exact: true })).toBeVisible();
  await expect(dialog.locator('.original-text')).toHaveText('第一段');
  await expect(dialog.locator('.diff-block')).toBeVisible();
  await expect(dialog.locator('.diff-pane--original')).toHaveText('第一段');
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('钥匙仍在周衡手里');
  const chip = dialog.locator('.segment-state-chip').first();
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  await chip.focus();
  await expect(chip).toBeFocused();
  await chip.hover();
  await expect(chip).toHaveAttribute('aria-expanded', 'false');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-expanded', 'true');
  await expect(dialog.getByText('状态依据', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      dialog.locator('.ant-modal-body').evaluate((body) => body.scrollWidth - body.clientWidth)
    )
    .toBeLessThanOrEqual(1);
  expect(startIds[1]).not.toBe(startIds[0]);
  expect(actions).toEqual(['start', 'cancel-start', 'start']);
  await dialog.getByLabel('状态值').fill('周衡');
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect(dialog.locator('.draft-stream-preview')).toHaveText('第二段成稿');
  await expect(dialog.locator('.diff-block')).toHaveCount(0);
  await page.evaluate(() =>
    (window as typeof window & { releaseSegmentEnd: () => void }).releaseSegmentEnd()
  );
  await expect(dialog.getByText('第 2 段待确认', { exact: true })).toBeVisible();
  await expect(dialog.locator('.original-text')).toHaveText('第二段');
  await expect(dialog.locator('.diff-pane--original')).toHaveText('第二段');
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('第二段成稿');
  expect(actions).toEqual(['start', 'cancel-start', 'start', 'continue']);
});
