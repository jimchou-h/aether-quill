import { expect, test } from '@playwright/test';

test('项目设置从总量打开明细，失败后重试并固定快照翻页', async ({ page }) => {
  let requests = 0;
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.fulfill({ json: { code: 0, data: {} } }));
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route('**/api/projects/usage-fixture/stats', (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          totalCharCount: 0,
          chapterCharCounts: [],
          totalTokens: 120,
          generationTotal: 1,
          generationCompleted: 1,
          generationFailed: 0,
        },
      },
    })
  );
  await page.route('**/api/projects/usage-fixture/token-usage**', (route) => {
    requests++;
    if (requests === 1)
      return route.fulfill({ status: 503, json: { code: 1500, message: 'unavailable' } });
    const url = new URL(route.request().url());
    const second = url.searchParams.get('page') === '2';
    if (second) expect(url.searchParams.get('cutoff')).toBe('42');
    return route.fulfill({
      json: {
        code: 0,
        data: {
          cutoff: '42',
          capturedSince: '2026-01-01T00:00:00.000Z',
          page: second ? 2 : 1,
          pages: 2,
          total: {
            attempts: 2,
            input: { tokens: 100, covered: 1 },
            output: { tokens: 20, covered: 1 },
            cache: { tokens: 0, covered: 1 },
          },
          operations: [
            {
              operationId: second ? 'op2' : 'op1',
              createdAt: '2026-01-02T00:00:00.000Z',
              attempts: [
                {
                  attemptId: 'a',
                  phase: second ? 'persona-state' : 'draft',
                  model: 'test',
                  status: second ? 'failed' : 'succeeded',
                  operationType: second ? 'new-chapter' : '章节改稿',
                  chapterNo: 1,
                  ...(second
                    ? {}
                    : { usage: { inputTokens: 100, outputTokens: 20, cacheTokens: 0 } }),
                },
              ],
              events: second
                ? []
                : [{ eventId: 'cached', phase: 'plot-context', result: 'reused' }],
            },
          ],
        },
      },
    });
  });
  await page.goto('/projects/usage-fixture/settings');
  const card = page.locator('.stat-card').filter({ hasText: 'AI 消耗 Token' });
  const trigger = card.getByRole('button', { name: '查看明细' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Token 用量明细' });
  await expect(dialog.getByRole('alert')).toHaveText('用量暂不可用，请重试');
  await dialog.getByRole('button', { name: '重新加载' }).click();
  const metric = card.getByText('120', { exact: true });
  await expect(metric).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: '刷新用量' })).toBeFocused();
  const labelBounds = await card.getByText('AI 消耗 Token', { exact: true }).boundingBox();
  const totalBounds = await metric.boundingBox();
  const triggerBounds = await trigger.boundingBox();
  expect(totalBounds!.x).toBeCloseTo(labelBounds!.x);
  expect(triggerBounds!.x).toBeGreaterThan(labelBounds!.x + labelBounds!.width);

  const list = dialog.getByRole('list', { name: '用量记录' });
  await list.locator('summary').filter({ hasText: '章节改稿' }).click();
  const calls = list.getByRole('list', { name: '调用与复用明细' });
  await expect(calls.getByText(/输入 100 · 输出 20 · 缓存命中 0/)).toBeVisible();
  await expect(calls.getByText('Redis 复用 · 无模型调用')).toBeVisible();
  await expect(dialog.getByText('缓存命中已计入输入用量。')).toBeVisible();
  await dialog.getByRole('button', { name: '下一页' }).click();
  await expect(dialog.getByText('2 / 2')).toBeVisible();
  await expect(metric).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 390, height: 720 });
  await trigger.click();
  await expect(dialog.getByText('2 / 2')).toBeVisible();
  await list.locator('summary').filter({ hasText: '新章写作' }).click();
  await expect(calls.getByText('章末人物状态')).toBeVisible();
  await expect(calls.getByText('输入 未知 · 输出 未知 · 缓存命中 未知')).toBeVisible();
  const fitsViewport = await dialog.locator('.ant-modal-content').evaluate((element) => {
    const { left, right, bottom } = element.getBoundingClientRect();
    return (
      left >= 0 &&
      right <= window.innerWidth &&
      bottom <= window.innerHeight &&
      element.scrollWidth === element.clientWidth
    );
  });
  expect(fitsViewport).toBe(true);
});
