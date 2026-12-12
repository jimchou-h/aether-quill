import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
});

test('项目和分页切换时迟到响应用量不能覆盖当前页面', async ({ page }) => {
  let releasePage!: () => void;
  const heldPage = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  let pageRequested = false;
  let pageOneCalls = 0;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.fulfill({ json: { code: 0, data: {} } }));
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'u', name: '作者' } } })
  );
  await page.route('**/api/projects/*/stats', (route) => {
    const isA = route.request().url().includes('/project-a/');
    return route.fulfill({
      json: {
        code: 0,
        data: {
          totalCharCount: isA ? 111 : 222,
          chapterCharCounts: [],
          generationTotal: 0,
          generationCompleted: 0,
          generationFailed: 0,
        },
      },
    });
  });
  await page.route('**/api/projects/*/token-usage**', async (route) => {
    const url = new URL(route.request().url());
    const isA = url.pathname.includes('/project-a/');
    const pageNo = Number(url.searchParams.get('page') || 1);
    if (isA && pageNo === 2) {
      pageRequested = true;
      await heldPage;
    }
    if (isA && pageNo === 1) pageOneCalls++;
    const input = isA ? (pageNo === 2 ? 900 : 100) : 200;
    const name = isA ? (pageNo === 2 ? '旧分页' : '甲项目') : '乙项目';
    return route.fulfill({
      json: {
        code: 0,
        data: {
          cutoff: '42',
          capturedSince: '2026-01-01',
          page: pageNo,
          pages: 2,
          total: {
            attempts: 1,
            input: { tokens: input, covered: 1 },
            output: { tokens: 0, covered: 1 },
            cache: { tokens: 0, covered: 1 },
          },
          operations: [
            {
              operationId: name,
              createdAt: '2026-01-01',
              attempts: [
                {
                  attemptId: 'a',
                  phase: name,
                  model: 'test',
                  status: 'succeeded',
                  operationType: name,
                  usage: { inputTokens: input, outputTokens: 0 },
                },
              ],
              events: [],
            },
          ],
        },
      },
    });
  });
  await page.goto('/projects/project-a/settings');
  const card = page.locator('.stat-card').filter({ hasText: 'AI 消耗 Token' });
  const trigger = card.getByRole('button', { name: '查看明细' });
  const dialog = page.getByRole('dialog', { name: 'Token 用量明细' });
  await expect(card).toContainText('100');
  await trigger.click();
  await dialog.getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => pageRequested).toBe(true);
  await dialog.getByRole('button', { name: '刷新用量' }).click();
  await expect.poll(() => pageOneCalls).toBeGreaterThanOrEqual(2);
  await expect(card).toContainText('100');
  const delayedResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/project-a/token-usage') &&
      new URL(response.url()).searchParams.get('page') === '2'
  );
  releasePage();
  await delayedResponse;
  await expect(page.getByText('旧分页')).toHaveCount(0);
  await expect(card).toContainText('100');
  await page.evaluate(() => {
    history.pushState({}, '', '/projects/project-b/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(card).toContainText('200');
  await expect(dialog).toBeHidden();
  await trigger.click();
  await expect(dialog.locator('summary').filter({ hasText: '乙项目' })).toBeVisible();
  await expect(page.getByText('甲项目')).toHaveCount(0);
  await expect(page.getByText('旧分页')).toHaveCount(0);
});

test('切换项目后，旧项目统计与用量迟到不会泄漏到新项目', async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending = 0;
  let completed = 0;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.fulfill({ json: { code: 0, data: {} } }));
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'u', name: '作者' } } })
  );
  await page.route('**/api/projects/*/stats', async (route) => {
    const old = route.request().url().includes('/project-a/');
    if (old) {
      pending++;
      await hold;
    }
    const result = await route.fulfill({
      json: {
        code: 0,
        data: {
          totalCharCount: old ? 111 : 222,
          chapterCharCounts: [],
          generationTotal: 0,
          generationCompleted: 0,
          generationFailed: 0,
        },
      },
    });
    if (old) completed++;
    return result;
  });
  await page.route('**/api/projects/*/token-usage**', async (route) => {
    const old = route.request().url().includes('/project-a/');
    if (old) {
      pending++;
      await hold;
    }
    const value = old ? 111 : 222;
    const result = await route.fulfill({
      json: {
        code: 0,
        data: {
          cutoff: '1',
          capturedSince: '2026-01-01',
          page: 1,
          pages: 1,
          total: {
            attempts: 1,
            input: { tokens: value, covered: 1 },
            output: { tokens: 0, covered: 1 },
            cache: { tokens: 0, covered: 1 },
          },
          operations: [
            {
              operationId: old ? 'a' : 'b',
              createdAt: '2026-01-01',
              attempts: [
                {
                  attemptId: 'a',
                  phase: old ? '甲阶段' : '乙阶段',
                  model: 'test',
                  status: 'succeeded',
                  operationType: old ? '甲项目' : '乙项目',
                  usage: { inputTokens: value, outputTokens: 0 },
                },
              ],
              events: [],
            },
          ],
        },
      },
    });
    if (old) completed++;
    return result;
  });
  await page.goto('/projects/project-a/settings');
  await expect.poll(() => pending).toBe(2);
  await page.evaluate(() => {
    history.pushState({}, '', '/projects/project-b/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  const card = page.locator('.stat-card').filter({ hasText: 'AI 消耗 Token' });
  const dialog = page.getByRole('dialog', { name: 'Token 用量明细' });
  await expect(card).toContainText('222');
  await card.getByRole('button', { name: '查看明细' }).click();
  const projectOperation = dialog.locator('summary').filter({ hasText: '乙项目' });
  await expect(projectOperation).toBeVisible();
  release();
  await expect.poll(() => completed).toBe(2);
  await expect(card).toContainText('222');
  await expect(projectOperation).toBeVisible();
  await expect(page.getByText('甲项目')).toHaveCount(0);
});

test('关闭明细后迟到的分页不会更改重开后的明细或总量', async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pending = false;
  let completed = false;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.fulfill({ json: { code: 0, data: {} } }));
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'u', name: '作者' } } })
  );
  await page.route('**/api/projects/project-a/stats', (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          totalCharCount: 1,
          chapterCharCounts: [],
          generationTotal: 0,
          generationCompleted: 0,
          generationFailed: 0,
        },
      },
    })
  );
  await page.route('**/api/projects/project-a/token-usage**', async (route) => {
    const second = new URL(route.request().url()).searchParams.get('page') === '2';
    if (second) {
      pending = true;
      await hold;
    }
    const value = second ? 900 : 100;
    const result = await route.fulfill({
      json: {
        code: 0,
        data: {
          cutoff: '42',
          capturedSince: '2026-01-01',
          page: second ? 2 : 1,
          pages: 2,
          total: {
            attempts: 1,
            input: { tokens: value, covered: 1 },
            output: { tokens: 0, covered: 1 },
            cache: { tokens: 0, covered: 1 },
          },
          operations: [],
        },
      },
    });
    if (second) completed = true;
    return result;
  });
  await page.goto('/projects/project-a/settings');
  const card = page.locator('.stat-card').filter({ hasText: 'AI 消耗 Token' });
  const trigger = card.getByRole('button', { name: '查看明细' });
  const dialog = page.getByRole('dialog', { name: 'Token 用量明细' });
  await expect(card).toContainText('100');
  await trigger.click();
  await dialog.getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => pending).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  release();
  await expect.poll(() => completed).toBe(true);
  await expect(card).toContainText('100');
  await trigger.click();
  await expect(dialog.getByText('1 / 2')).toBeVisible();
});
