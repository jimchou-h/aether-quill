import { expect, test } from '@playwright/test';

test('分块详情显示实际发布版本，旧分块版本未知', async ({ page }) => {
  const projectId = 'index-version-fixture';
  const documents = [
    {
      id: 'new',
      projectId,
      title: '新版索引',
      content: '新正文',
      docType: 'other',
      version: 3,
      indexStatus: 'failed',
      publishedIndexVersion: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'legacy',
      projectId,
      title: '旧版索引',
      content: '旧正文',
      docType: 'other',
      version: 2,
      indexStatus: 'stale',
      publishedIndexVersion: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ];
  await page.addInitScript(() => localStorage.setItem('token', 'index-version-fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`**/api/projects/${projectId}/documents`, (route) =>
    route.fulfill({ json: { code: 0, data: documents } })
  );
  await page.route('**/api/documents/*/chunks', (route) => {
    const isNew = route.request().url().includes('/new/');
    return route.fulfill({
      json: {
        code: 0,
        data: [
          { id: 'chunk', content: '分块内容', metadata: isNew ? { publishedIndexVersion: 2 } : {} },
        ],
      },
    });
  });
  await page.goto(`/projects/${projectId}/knowledge`);
  await page
    .locator('article')
    .filter({ hasText: '新版索引' })
    .getByRole('button', { name: '详情' })
    .click();
  await page.getByRole('button', { name: '查看 Chunks' }).click();
  await expect(
    page.getByText(/当前文档版本：v3.*索引状态：索引失败.*已发布分块版本：v2/)
  ).toBeVisible();
  await page
    .locator('article')
    .filter({ hasText: '旧版索引' })
    .getByRole('button', { name: '详情' })
    .click();
  await page.getByRole('button', { name: '查看 Chunks' }).click();
  await expect(
    page.getByText(/当前文档版本：v2.*索引状态：索引过期.*已发布分块版本：未知/)
  ).toBeVisible();
});
