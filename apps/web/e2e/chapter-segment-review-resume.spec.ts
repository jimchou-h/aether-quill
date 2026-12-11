import { expect, test } from '@playwright/test';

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
                content:
                  applyAttempts >= 2
                    ? '已确认第一段\n\n修改后的第二段'
                    : '原文第一段\n\n原文第二段',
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
    if (route.request().method() === 'GET') {
      gets++;
      return route.fulfill({ json: { code: 0, data: session } });
    }
    const body = route.request().postDataJSON() as Record<string, unknown>;
    calls.push(body);
    if (body.action === 'continue') {
      continued++;
      if (continued === 1)
        return route.fulfill({ status: 503, json: { code: 1500, message: '暂时不可用' } });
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
              content: '已确认第一段\n\n修改后的第二段',
              summary: '',
              updatedAt: '2026-01-02T00:00:00Z',
            },
          }
        : session;
    return route.fulfill({ json: { code: 0, data } });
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
  await expect(dialog.getByText('已确认第一段')).toBeVisible();
  await expect(dialog.locator('textarea').last()).toHaveValue('待确认第二段');
  expect(calls).toEqual([]);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload();
  dialog = await open();
  await expect(dialog.locator('textarea').last()).toHaveValue('待确认第二段');
  expect(gets).toBeGreaterThanOrEqual(2);
  expect(calls).toEqual([]);
  await dialog.locator('textarea').last().fill('修改后的第二段');
  await dialog.getByLabel('沿用正文衔接').check();
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect(dialog.getByText(/暂时不可用|确认本段失败/)).toBeVisible();
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect(dialog.getByText(/全部段落已确认/).first()).toBeVisible();
  expect(calls[0]!.clientRequestId).toBe(calls[1]!.clientRequestId);
  expect(calls[0]!.revision).toBe(4);
  await dialog.getByRole('button', { name: '应用优化正文' }).click();
  await expect(dialog.getByText(/原章已变化|冲突/)).toBeVisible();
  await expect(dialog.getByText('修改后的第二段')).toBeVisible();
  await dialog.getByRole('button', { name: '应用优化正文' }).click();
  await expect.poll(() => calls.filter((x) => x.action === 'apply').length).toBe(2);
  await expect(page.getByText(/逐段改写已应用.*人物状态同步失败/).first()).toBeVisible();
  await expect(page.locator('pre.content-text')).toContainText('修改后的第二段');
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
  await expect(dialog.locator('textarea').last()).toHaveValue('待确认');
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
  await expect(dialog.locator('textarea').last()).toHaveValue('新状态');
  release();
  await expect(dialog.locator('textarea').last()).toHaveValue('新状态');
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
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, async (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { code: 0, data: session } });
    const body = route.request().postDataJSON();
    if (body.action === 'continue') {
      started = true;
      await wait;
      return route.fulfill({
        json: { code: 0, data: { ...session, revision: 2, pending: '迟到结果' } },
      });
    }
    expect(body.action).toBe('cancel');
    cancelled = true;
    return route.fulfill({
      json: { code: 0, data: { ...session, revision: 2, status: 'cancelled' } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.locator('textarea').last()).toHaveValue('待确认');
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect.poll(() => started).toBe(true);
  await dialog.getByRole('button', { name: '取消逐段改写' }).click();
  await expect.poll(() => cancelled).toBe(true);
  release();
  await expect(dialog.getByText('已取消逐段改写')).toBeVisible();
  await expect(dialog.getByText('迟到结果')).toHaveCount(0);
});

test('失败且有检查点时显式恢复，仍需作者确认', async ({ page }) => {
  const projectId = 'retry-interrupted';
  const base = `**/api/projects/${projectId}`;
  const actions: Record<string, unknown>[] = [];
  const generating = {
    id: 's',
    revision: 3,
    status: 'failed',
    canRetry: true,
    baseUpdatedAt: '2026-01-01T00:00:00Z',
    operationId: 'op',
    confirmed: ['已确认'],
    pending: '上次待确认',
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
      return route.fulfill({ json: { code: 0, data: generating } });
    const body = route.request().postDataJSON();
    actions.push(body);
    return route.fulfill({
      json: { code: 0, data: { ...generating, status: 'waiting', revision: 4, canRetry: false } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await expect(dialog.getByRole('button', { name: '恢复上次检查点' })).toBeEnabled();
  expect(actions).toEqual([]);
  await dialog.getByRole('button', { name: '恢复上次检查点' }).click();
  await expect(dialog.locator('textarea').last()).toHaveValue('上次待确认');
  await expect(dialog.getByRole('button', { name: '确认本段并继续' })).toBeEnabled();
  expect(actions).toHaveLength(1);
  expect(actions[0]!.action).toBe('retry');
  expect(actions[0]!.revision).toBe(3);
  expect(actions[0]!.clientRequestId).toMatch(/^[0-9a-f-]{36}$/i);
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
  await expect(dialog.getByRole('button', { name: '取消逐段改写' })).toBeEnabled();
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
  await expect(page.getByText('逐段改写已应用').first()).toBeVisible();
  await expect(page.locator('pre.content-text')).toHaveText('正式正文');
});
