import { expect, test } from '@playwright/test';

test('项目设置从总量打开明细，失败后重试并固定快照翻页', async ({ page }) => {
  let requests = 0;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.fulfill({ json: { code: 0, data: {} } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } }));
  await page.route('**/api/projects/usage-fixture/stats', (route) => route.fulfill({ json: { code: 0, data: { totalCharCount: 0, chapterCharCounts: [], totalTokens: 120, generationTotal: 1, generationCompleted: 1, generationFailed: 0 } } }));
  await page.route('**/api/projects/usage-fixture/token-usage**', (route) => {
    requests++;
    if (requests === 1) return route.fulfill({ status: 503, json: { code: 1500, message: 'unavailable' } });
    const url = new URL(route.request().url());
    const second = url.searchParams.get('page') === '2';
    if (second) expect(url.searchParams.get('cutoff')).toBe('42');
    return route.fulfill({ json: { code: 0, data: { cutoff: '42', capturedSince: '2026-01-01T00:00:00.000Z', page: second ? 2 : 1, pages: 2, total: { attempts: 2, input: { tokens: 100, covered: 1 }, output: { tokens: 20, covered: 1 }, cache: { tokens: 0, covered: 1 } }, operations: [{ operationId: second ? 'op2' : 'op1', createdAt: '2026-01-02T00:00:00.000Z', attempts: [{ attemptId: 'a', phase: 'draft', model: 'test', status: 'succeeded', operationType: '章节改稿', chapterNo: 1, usage: { inputTokens: 100, outputTokens: 20, cacheTokens: 0 } }], events: [] }] } } });
  });
  await page.goto('/projects/usage-fixture/settings');
  await page.getByRole('button', { name: /AI 消耗 Token/ }).click();
  await expect(page.getByText('用量暂不可用，请重试')).toBeVisible();
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByRole('button', { name: /AI 消耗 Token/ })).toContainText('120');
  await page.locator('summary').filter({ hasText: '章节改稿' }).click();
  await expect(page.getByText(/输入 100 · 输出 20 · 缓存 0/)).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByText('2 / 2')).toBeVisible();
  await expect(page.getByRole('button', { name: /AI 消耗 Token/ })).toContainText('120');
});
