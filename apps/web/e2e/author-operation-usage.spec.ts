import { expect, test } from '@playwright/test';

test('刷新后查询对应章节的上次改写用量，不重新生成', async ({ page }) => {
  test.setTimeout(45_000);
  const projectId = 'usage-fixture';
  const base = `**/api/projects/${projectId}`;
  let generations = 0;
  let lookups = 0;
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
                content: '正文',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
              {
                chapterNo: 2,
                title: '第二章',
                content: '正文二',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/*/optimize/draft`, (route) => {
    generations++;
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"start","traceId":"draft-trace-1","chapterNo":1}\n\n',
    });
  });
  await page.route(`${base}/author-operations/draft-trace-1/usage`, (route) => {
    lookups++;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          attempts: 2,
          input: { tokens: 100, covered: 2 },
          output: { tokens: null, covered: 0 },
          cache: { tokens: 10, covered: 1 },
        },
      },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('tab').filter({ hasText: '第一章' }).click();
  const optimizeButton = page.getByRole('button', { name: /章节优化|文笔优化/ }).first();
  await optimizeButton.click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  const queryUsage = dialog.getByRole('button', { name: '查上次改写用量' });
  await expect(queryUsage).toHaveCount(0);
  await dialog.getByRole('button', { name: '直接改写', exact: true }).click();
  await dialog.getByLabel('文笔优化要求').fill('收紧节奏');
  await dialog.getByRole('button', { name: '直接生成正文' }).click({ timeout: 10_000 });
  await expect(queryUsage).toBeVisible();
  await page.reload();
  await page.getByRole('tab').filter({ hasText: '第一章' }).click();
  await optimizeButton.click();
  await queryUsage.click();
  await expect(dialog).toContainText('输入 100（2/2）');
  await expect(dialog).toContainText('输出 未知（0/2）');
  expect(lookups).toBe(1);
  expect(generations).toBe(1);
});
