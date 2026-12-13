import { expect, test } from '@playwright/test';

const sse = (data: Record<string, unknown>) => ({
  contentType: 'text/event-stream',
  body: [
    {
      event: 'segment_start',
      pendingOriginal: data.pendingOriginal ?? '原文',
      segmentIndex: ((data.confirmed as string[] | undefined)?.length ?? 0) + 1,
      segmentTotal: data.segmentTotal ?? 2,
      operationId: 'op',
    },
    { event: 'content', data: data.pending ?? '' },
    { event: 'end', data },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join(''),
});

for (const delayed of [false, true]) {
  test(
    delayed ? '迟到的逐段恢复不覆盖作者选择的模式' : '切换模式前保护未确认的正文和状态',
    async ({ page }) => {
      const projectId = `mode-guard-${delayed}`;
      const base = `**/api/projects/${projectId}`;
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                    content: '原文',
                    summary: '',
                    updatedAt: '2026-01-01T00:00:00Z',
                  },
                ],
              },
            },
          },
        })
      );
      await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, async (route) => {
        if (delayed) await wait;
        await route.fulfill({
          json: {
            code: 0,
            data: {
              id: 's',
              revision: 1,
              status: 'waiting',
              confirmed: [],
              pending: '待确认正文',
              pendingOriginal: '原文',
              changes: [{ subject: '林舟', field: 'holder', value: '钥匙', evidence: '待确认' }],
              stateKnown: true,
              inheritedState: '',
              segmentTotal: 2,
            },
          },
        });
      });
      await page.goto(`/projects/${projectId}/chapters`);
      await page
        .getByRole('button', { name: /章节优化|文笔优化/ })
        .first()
        .click();
      const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
      if (delayed) {
        await dialog.getByRole('button', { name: '自动循环', exact: true }).click();
        const response = page.waitForResponse(
          (result) =>
            result.url().endsWith('/optimize/segment-review') && result.request().method() === 'GET'
        );
        release();
        await (await response).finished();
        await expect(dialog.getByRole('button', { name: '自动循环', exact: true })).toHaveAttribute(
          'aria-pressed',
          'true'
        );
        await expect(dialog.getByText('待确认正文')).toHaveCount(0);
      } else {
        await expect(dialog.locator('.diff-pane--draft')).toHaveText('待确认正文');
        await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
        await dialog.getByRole('textbox', { name: '优化正文（可编辑）' }).fill('作者修改正文');
        await dialog.getByRole('button', { name: /holder|持有/ }).click();
        await dialog.getByLabel('状态值').fill('新钥匙');
        await dialog.getByRole('button', { name: '方案改写', exact: true }).click();
        const confirm = page.getByRole('dialog').filter({ hasText: '未确认的修改' });
        await expect(confirm).toBeVisible();
        await confirm.getByRole('button', { name: '继续编辑' }).click();
        await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue(
          '作者修改正文'
        );
        await expect(dialog.getByLabel('状态值')).toHaveValue('新钥匙');
        await dialog.getByRole('button', { name: '方案改写', exact: true }).click();
        await confirm.getByRole('button', { name: '放弃修改并切换' }).click();
        await expect(dialog.getByRole('button', { name: '方案改写', exact: true })).toHaveAttribute(
          'aria-pressed',
          'true'
        );
      }
    }
  );
}

test('无法归属的旧逐段草稿显示核对提示', async ({ page }) => {
  const projectId = 'review-legacy-identity';
  const chapterId = 'inserted-chapter';
  const base = `/api/projects/${projectId}`;
  const notice = '旧逐段草稿已保留，暂时无法确认归属，请核对原章节';
  const requests: { method: string; chapterId: string | null }[] = [];
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`**${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '合成工作区' },
          settings: {},
          personas: [],
          knowledge: {
            outlineSummary: '',
            chapters: [
              {
                chapterId,
                chapterNo: 2,
                title: '新插章节',
                content: '新插章节的原文',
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
    (url) => url.pathname === `${base}/knowledge/chapters/2/optimize/segment-review`,
    (route) => {
      const request = route.request();
      requests.push({
        method: request.method(),
        chapterId: new URL(request.url()).searchParams.get('expectedChapterId'),
      });
      return route.fulfill({ status: 409, json: { code: 409, msg: notice } });
    }
  );
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('button', { name: /章节优化|文笔优化/ }).first().click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.getByText(notice, { exact: true })).toBeVisible();
  await expect(dialog.locator('.diff-pane--draft')).toHaveCount(0);
  expect(requests.length).toBeGreaterThan(0);
  for (const request of requests) {
    expect(request).toEqual({ method: 'GET', chapterId });
  }
});

test('逐段会话重新打开可恢复；重试幂等、冲突保留草稿并显式应用', async ({ page }) => {
  const projectId = 'resume-review';
  const base = `**/api/projects/${projectId}`;
  const calls: Array<Record<string, unknown>> = [];
  const waiting = {
    id: 'session-1',
    revision: 4,
    status: 'waiting',
    baseUpdatedAt: '2026-01-01T00:00:00Z',
    operationId: 'operation',
    confirmed: ['已确认第一段'],
    pending: '待确认第二段',
    pendingOriginal: '原文第二段',
    changes: [],
    stateKnown: false,
    inheritedState: '',
    segmentTotal: 2,
  };
  let session: typeof waiting | null = waiting;
  let continued = 0;
  let applyAttempts = 0;
  let gets = 0;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                content: applyAttempts >= 2 ? '最终编辑正文' : '原文第一段\n\n原文第二段',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review{,/stream}`, (route) => {
    if (route.request().method() === 'GET') {
      gets++;
      return route.fulfill({ json: { code: 0, data: session } });
    }
    const body = route.request().postDataJSON() as Record<string, unknown>;
    calls.push(body);
    if (body.action === 'continue') {
      continued++;
      if (continued === 1)
        return route.fulfill({
          contentType: 'text/event-stream',
          body: `data: ${JSON.stringify({ event: 'error', data: '暂时不可用', status: 503 })}\n\n`,
        });
      session = {
        ...waiting,
        revision: 5,
        status: 'complete',
        confirmed: ['已确认第一段', '修改后的第二段'],
        pending: '',
      };
    }
    if (body.action === 'apply') {
      applyAttempts++;
      if (applyAttempts === 1)
        return route.fulfill({ status: 409, json: { code: 1307, message: '原章已变化' } });
      session = {
        ...waiting,
        revision: 6,
        status: 'applied',
        confirmed: ['已确认第一段', '修改后的第二段'],
        pending: '',
      };
    }
    if (body.action === 'cancel') session = { ...waiting, revision: 5, status: 'cancelled' };
    const data =
      body.action === 'apply' && applyAttempts >= 2
        ? {
            ...session,
            postprocessWarning: '人物状态同步失败',
            chapter: {
              chapterNo: 1,
              title: '第一章',
              content: '最终编辑正文',
              summary: '',
              updatedAt: '2026-01-02T00:00:00Z',
            },
          }
        : session;
    return route.request().url().endsWith('/stream')
      ? route.fulfill(sse(data!))
      : route.fulfill({ json: { code: 0, data } });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  const open = async () => {
    await page
      .getByRole('button', { name: /章节优化|文笔优化/ })
      .first()
      .click();
    return page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  };
  let dialog = await open();
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('待确认第二段');
  await expect(dialog.locator('.original-text')).toHaveText('原文第二段');
  await expect(dialog.getByText('已确认第一段')).toBeHidden();
  await dialog.getByText('已确认正文（1 段）').click();
  await expect(dialog.getByText('已确认第一段')).toBeVisible();
  expect(calls).toEqual([]);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload();
  dialog = await open();
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('待确认第二段');
  await expect(dialog.locator('.original-text')).toHaveText('原文第二段');
  expect(gets).toBeGreaterThanOrEqual(2);
  expect(calls).toEqual([]);
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('待确认第二段');
  await dialog.locator('.diff-pane--draft').click();
  const segmentEditor = dialog.getByRole('textbox', { name: '优化正文（可编辑）' });
  await expect(segmentEditor).toBeFocused();
  await segmentEditor.fill('修改后的第二段');
  await expect(dialog.locator('.diff-block')).toHaveCount(0);
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect(dialog.getByText(/暂时不可用|确认本段失败/)).toBeVisible();
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect(dialog.getByText(/全部段落已确认/).first()).toBeVisible();
  expect(calls[0]!.clientRequestId).toBe(calls[1]!.clientRequestId);
  expect(calls[0]!.revision).toBe(4);
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('已确认第一段\n\n修改后的第二段');
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  await dialog.getByRole('textbox', { name: '优化正文（可编辑）' }).fill('最终编辑正文');
  await dialog.getByRole('button', { name: '应用优化正文' }).click();
  const confirmation = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: '确认应用', exact: true }) });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect(dialog.getByText(/原章已变化|冲突/)).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue(
    '最终编辑正文'
  );
  await dialog.getByRole('button', { name: '应用优化正文' }).click();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect.poll(() => calls.filter((x) => x.action === 'apply').length).toBe(2);
  const applications = calls.filter((x) => x.action === 'apply');
  expect(applications[0]!.text).toBe('最终编辑正文');
  expect(applications[1]!.text).toBe('最终编辑正文');
  expect(applications[0]!.clientRequestId).toBe(applications[1]!.clientRequestId);
  await expect(page.getByText(/逐段改写已应用.*人物状态同步失败/).first()).toBeVisible();
  await expect(page.locator('pre.content-text')).toContainText('最终编辑正文');
  await expect(page.getByText('应用失败，草稿已保留')).toHaveCount(0);
});

test('逐段取消后不再恢复旧会话', async ({ page }) => {
  const projectId = 'cancel-review';
  const base = `**/api/projects/${projectId}`;
  let cancelled = false;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                content: '原文',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: {
          code: 0,
          data: cancelled
            ? null
            : {
                id: 's',
                revision: 1,
                status: 'waiting',
                baseUpdatedAt: '2026-01-01T00:00:00Z',
                operationId: 'op',
                confirmed: [],
                pending: '待确认',
                changes: [],
                stateKnown: false,
                inheritedState: '',
                segmentTotal: 2,
              },
        },
      });
    const body = route.request().postDataJSON();
    expect(body.action).toBe('cancel');
    expect(body.revision).toBe(1);
    cancelled = true;
    return route.fulfill({
      json: { code: 0, data: { id: 's', revision: 2, status: 'cancelled' } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue('待确认');
  await dialog.getByRole('button', { name: '取消逐段改写' }).click();
  await expect(dialog.getByText('已取消逐段改写')).toBeVisible();
});

test('重开后迟到的旧读取不会覆盖当前会话', async ({ page }) => {
  const projectId = 'stale-review';
  const base = `**/api/projects/${projectId}`;
  let reads = 0;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session = (pending: string) => ({
    id: 's',
    revision: 1,
    status: 'waiting',
    baseUpdatedAt: '2026-01-01T00:00:00Z',
    operationId: 'op',
    confirmed: [],
    pending,
    changes: [],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 2,
  });
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                content: '原文',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, async (route) => {
    reads++;
    if (reads === 1) {
      await wait;
      return route.fulfill({ json: { code: 0, data: session('旧状态') } });
    }
    return route.fulfill({ json: { code: 0, data: session('新状态') } });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  const open = () =>
    page
      .getByRole('button', { name: /章节优化|文笔优化/ })
      .first()
      .click();
  await open();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await open();
  await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue('新状态');
  release();
  await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue('新状态');
});

test('确认请求进行中可取消，迟到结果不能恢复会话', async ({ page }) => {
  const projectId = 'cancel-pending';
  const base = `**/api/projects/${projectId}`;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  let cancelled = false;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                content: '原文',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  const session = {
    id: 's',
    revision: 1,
    status: 'waiting',
    baseUpdatedAt: '2026-01-01T00:00:00Z',
    operationId: 'op',
    confirmed: [],
    pending: '待确认',
    changes: [],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 2,
  };
  await page.route(
    `${base}/knowledge/chapters/1/optimize/segment-review{,/stream}`,
    async (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({ json: { code: 0, data: session } });
      const body = route.request().postDataJSON();
      if (body.action === 'continue') {
        started = true;
        await wait;
        return route.fulfill(sse({ ...session, revision: 2, pending: '迟到结果' }));
      }
      expect(body.action).toBe('cancel');
      cancelled = true;
      return route.fulfill({
        json: { code: 0, data: { ...session, revision: 2, status: 'cancelled' } },
      });
    }
  );
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.getByRole('textbox', { name: '优化正文（可编辑）' })).toHaveValue('待确认');
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect.poll(() => started).toBe(true);
  const progressPanel = dialog.locator('.ai-task-progress');
  await expect(progressPanel).toHaveCount(1);
  await expect(progressPanel).toContainText('正在生成第 2 段…');
  await expect(dialog.getByRole('button', { name: '取消逐段改写' })).toHaveCount(0);
  await progressPanel.getByRole('button', { name: '中断', exact: true }).click();
  await expect.poll(() => cancelled).toBe(true);
  release();
  await expect(dialog.getByText('已取消逐段改写')).toBeVisible();
  await expect(dialog.getByText('迟到结果')).toHaveCount(0);
});

test('失败后恢复、编辑并逐段继续，最终应用保留作者改稿', async ({ page }) => {
  const projectId = 'retry-interrupted';
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
  const base = `**/api/projects/${projectId}`;
  const actions: Record<string, unknown>[] = [];
  let chapter = {
    chapterNo: 1,
    title: '第一章',
    content: '原文',
    summary: '',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  let session = {
    id: 's',
    revision: 3,
    status: 'failed',
    canRetry: true,
    baseUpdatedAt: chapter.updatedAt,
    operationId: 'op',
    confirmed: ['已确认'],
    pending: '上次待确认',
    pendingOriginal: '本段原文',
    changes: [],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 3,
  };
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
            chapters: [chapter],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review{,/stream}`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { code: 0, data: session } });
    const body = route.request().postDataJSON();
    actions.push(body);
    if (body.action === 'retry') {
      session = { ...session, status: 'waiting', revision: 4, canRetry: false };
      return route.fulfill({ json: { code: 0, data: session } });
    }
    if (body.action === 'continue') {
      const confirmed = [...session.confirmed, body.text];
      const complete = confirmed.length === session.segmentTotal;
      session = {
        ...session,
        status: complete ? 'complete' : 'waiting',
        revision: session.revision + 2,
        confirmed,
        pendingOriginal: complete ? '' : '第三段原文',
        pending: complete ? '' : '第三段生成稿',
      };
      return route.fulfill(sse(session));
    }
    if (body.action === 'apply') {
      chapter = { ...chapter, content: body.text };
      session = { ...session, status: 'applied', revision: session.revision + 2 };
      return route.fulfill({ json: { code: 0, data: { ...session, chapter } } });
    }
    return route.abort();
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.getByRole('button', { name: '恢复上次检查点' })).toBeEnabled();
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('上次待确认');
  expect(actions).toEqual([]);
  const edit = dialog.getByRole('button', { name: '编辑正文', exact: true });
  await expect(edit).toBeEnabled();
  await edit.click();
  const editor = dialog.getByRole('textbox', { name: '优化正文（可编辑）' });
  await expect(editor).toHaveValue('上次待确认');
  await expect(editor).toBeFocused();
  await expect(dialog.getByRole('button', { name: '确认本段并继续' })).toBeEnabled();
  await page.keyboard.press('End');
  await page.keyboard.insertText('，手动修正');
  await expect(editor).toHaveValue('上次待确认，手动修正');
  expect(actions).toHaveLength(1);
  expect(actions[0]!.action).toBe('retry');
  expect(actions[0]!.revision).toBe(3);
  expect(actions[0]!.clientRequestId).toMatch(/^[0-9a-f-]{36}$/i);
  const confirm = dialog.getByRole('button', { name: '确认本段并继续' });
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('第三段生成稿');
  expect(actions).toHaveLength(2);
  expect(actions[1]).toMatchObject({
    action: 'continue',
    revision: 4,
    expectedIndex: 1,
    text: '上次待确认，手动修正',
    changes: [],
    stateUnknown: true,
  });

  await confirm.click();
  const completedText = '已确认\n\n上次待确认，手动修正\n\n第三段生成稿';
  const expectedChapterText = `${completedText}\n\n作者整章修改`;
  await expect(dialog.locator('.diff-pane--draft')).toHaveText(completedText);
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  const finalEditor = dialog.getByRole('textbox', { name: '优化正文（可编辑）' });
  await finalEditor.fill(expectedChapterText);
  await dialog.getByRole('button', { name: '方案改写', exact: true }).click();
  const modeConfirmation = page.getByRole('dialog').filter({ hasText: '未确认的修改' });
  await expect(modeConfirmation).toBeVisible();
  await modeConfirmation.getByRole('button', { name: '继续编辑' }).click();
  await expect(finalEditor).toHaveValue(expectedChapterText);
  await dialog.getByRole('button', { name: '应用优化正文' }).click();
  expect(actions.map(({ action }) => action)).toEqual(['retry', 'continue', 'continue']);
  const confirmation = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: '确认应用', exact: true }) });
  await confirmation.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect(page.locator('pre.content-text')).toHaveText(expectedChapterText);
  expect(actions[2]).toMatchObject({ action: 'continue', revision: 6, expectedIndex: 2 });
  expect(actions[3]).toMatchObject({ action: 'apply', revision: 8, text: expectedChapterText });
  expect(actions).toHaveLength(4);
  await page.reload();
  await expect(page.locator('pre.content-text')).toHaveText(expectedChapterText);
});

test('服务未确认旧请求结束时不可恢复，允许等待或取消', async ({ page }) => {
  const projectId = 'retry-active';
  const base = `**/api/projects/${projectId}`;
  let posts = 0;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                content: '原文',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, (route) => {
    if (route.request().method() !== 'GET') posts++;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          id: 's',
          revision: 3,
          status: 'generating',
          canRetry: false,
          baseUpdatedAt: '2026-01-01T00:00:00Z',
          operationId: 'op',
          confirmed: [],
          pending: '旧稿',
          pendingOriginal: '原文',
          changes: [],
          stateKnown: true,
          inheritedState: '',
          segmentTotal: 2,
        },
      },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.getByRole('button', { name: '恢复上次检查点' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '编辑正文', exact: true })).toBeDisabled();
  await expect(
    dialog.locator('.ai-task-progress').getByRole('button', { name: '中断', exact: true })
  ).toBeEnabled();
  expect(posts).toBe(0);
});

test('刷新后轮询生成中会话直至待确认，不发起新生成', async ({ page }) => {
  const projectId = 'poll-review';
  const base = `**/api/projects/${projectId}`;
  let gets = 0;
  let posts = 0;
  const session = {
    id: 'poll-session',
    revision: 3,
    baseUpdatedAt: '2026-01-01T00:00:00Z',
    operationId: 'op',
    confirmed: ['已确认第一段'],
    pending: '恢复的第二段',
    pendingOriginal: '原文第二段',
    changes: [],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 2,
  };
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
                content: '原文第一段\n\n原文第二段',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review{,/stream}`, (route) => {
    if (route.request().method() !== 'GET') {
      posts++;
      return route.abort();
    }
    gets++;
    return route.fulfill({
      json: { code: 0, data: { ...session, status: gets === 1 ? 'generating' : 'waiting' } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.locator('.ai-task-progress')).toBeVisible();
  await expect(dialog.locator('.original-text')).toHaveText('原文第二段');
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('恢复的第二段');
  await expect(dialog.getByRole('button', { name: '确认本段并继续' })).toBeVisible();
  await expect(dialog.locator('.diff-pane--original')).toHaveText('原文第二段');
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('恢复的第二段');
  expect(gets).toBe(2);
  await page.waitForTimeout(2000);
  expect(gets).toBe(2);
  expect(posts).toBe(0);
});

test('无后处理警示时正常应用并显示正式章节', async ({ page }) => {
  const project = 'apply-clean';
  const base = `**/api/projects/${project}`;
  let applied = false;
  const chapter = {
    chapterNo: 1,
    title: '第一章',
    content: '原正文',
    summary: '',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  const session = {
    id: 's',
    revision: 3,
    status: 'complete',
    baseUpdatedAt: chapter.updatedAt,
    operationId: 'op',
    confirmed: ['正式正文'],
    pending: '',
    changes: [],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 1,
  };
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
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
            chapters: [{ ...chapter, content: applied ? '正式正文' : chapter.content }],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { code: 0, data: session } });
    applied = true;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          ...session,
          revision: 4,
          status: 'applied',
          chapter: { ...chapter, content: '正式正文' },
        },
      },
    });
  });
  await page.goto(`/projects/${project}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await dialog.getByRole('button', { name: '应用优化正文' }).click();
  const confirmation = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: '确认应用', exact: true }) });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '确认应用', exact: true }).click();
  await expect(page.getByText('逐段改写已应用').first()).toBeVisible();
  await expect(page.locator('pre.content-text')).toHaveText('正式正文');
});
