import { expect, test } from '@playwright/test';

test('分块和版本历史诊断只读，V2 索引期间显示 V1 已发布分块', async ({ page }) => {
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
    {
      id: 'rebuilding',
      projectId,
      title: '重建中的文档',
      content: 'V2 当前正文',
      docType: 'other',
      version: 2,
      indexStatus: 'indexing',
      publishedIndexVersion: 1,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    },
  ];
  const writeRequests: string[] = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (
      request.method() !== 'GET' &&
      /\/api\/(?:projects\/[^/]+\/documents|documents\/)/.test(pathname)
    ) {
      writeRequests.push(request.method() + ' ' + pathname);
    }
  });
  await page.addInitScript(() => localStorage.setItem('token', 'index-version-fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`**/api/projects/${projectId}/documents`, (route) =>
    route.fulfill({ json: { code: 0, data: documents } })
  );
  await page.route('**/api/documents/*/chunks', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/rebuilding/chunks')) {
      return route.fulfill({
        json: {
          code: 0,
          data: [
            {
              id: 'published-v1-chunk',
              content: 'V1 已发布分块原文。',
              metadata: { publishedIndexVersion: 1 },
            },
          ],
        },
      });
    }
    const isNew = path.endsWith('/new/chunks');
    return route.fulfill({
      json: {
        code: 0,
        data: [
          { id: 'chunk', content: '分块内容', metadata: isNew ? { publishedIndexVersion: 2 } : {} },
        ],
      },
    });
  });
  const exactPreview = '甲'.repeat(200);
  const longPreview = '乙'.repeat(200);
  const versionTimestamp = '2026-01-02T00:00:00Z';
  await page.route('**/api/documents/rebuilding/versions', (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: [
          {
            version: 2,
            title: 'V2 历史标题',
            content: longPreview + '丙',
            createdAt: versionTimestamp,
          },
          {
            version: 1,
            title: 'V1 历史标题',
            content: exactPreview,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
    })
  );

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

  await page
    .locator('article')
    .filter({ hasText: '重建中的文档' })
    .getByRole('button', { name: '详情' })
    .click();
  await page.getByRole('button', { name: '查看 Chunks' }).click();
  await expect(
    page.getByText(/当前文档版本：v2.*索引状态：索引中.*已发布分块版本：v1/)
  ).toBeVisible();
  await expect(page.getByText('V1 已发布分块原文。', { exact: true })).toBeVisible();
  await expect(page.getByText('ID: published-v1-chunk', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '查看版本历史' }).click();
  const history = page
    .locator('div.detail-section')
    .filter({ has: page.getByRole('heading', { name: '版本历史（2）' }) });
  await expect(history.getByText('v2', { exact: true })).toBeVisible();
  await expect(history.getByText('V2 历史标题', { exact: true })).toBeVisible();
  await expect(history.getByText('V1 历史标题', { exact: true })).toBeVisible();
  const formattedTimestamp = await page.evaluate(
    (time) => new Date(time).toLocaleString(),
    versionTimestamp
  );
  await expect(history.getByText(formattedTimestamp, { exact: true })).toBeVisible();
  await expect(history.getByText(exactPreview, { exact: true })).toBeVisible();
  await expect(history.getByText(longPreview + '...', { exact: true })).toBeVisible();
  expect(writeRequests).toEqual([]);
});

test('五种索引状态按入口操作，失败后可重试，显式操作只提交一次', async ({ page }) => {
  const projectId = 'index-actions-fixture';
  const states = [
    { id: 'pending', title: '待处理文档', label: '待索引' },
    { id: 'indexing', title: '处理中文档', label: '索引中' },
    { id: 'completed', title: '已完成文档', label: '已索引' },
    { id: 'failed', title: '失败文档', label: '索引失败' },
    { id: 'stale', title: '过期文档', label: '索引过期' },
  ];
  const documents = states.map(({ id, title }) => ({
    id,
    projectId,
    title,
    content: '文档正文',
    docType: 'other',
    version: 2,
    indexStatus: id,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  const reindexRequests: string[] = [];
  const saveRequests: unknown[] = [];
  const authoredDocument = {
    ...documents[0],
    id: 'authored',
    title: '作者新建的文档',
    content: '待索引的正文',
    version: 1,
  };

  await page.addInitScript(() => localStorage.setItem('token', 'index-actions-fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`**/api/projects/${projectId}/documents`, (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { code: 0, data: documents } });
    }
    if (route.request().method() !== 'POST') return route.abort();
    saveRequests.push(route.request().postDataJSON());
    documents.push(authoredDocument);
    return route.fulfill({ json: { code: 0, data: authoredDocument } });
  });
  await page.route('**/api/documents/authored', (route) => {
    if (route.request().method() !== 'PUT') return route.abort();
    saveRequests.push(route.request().postDataJSON());
    authoredDocument.version += 1;
    authoredDocument.content = '重新保存的正文';
    return route.fulfill({ json: { code: 0, data: authoredDocument } });
  });
  await page.route('**/api/documents/completed/chunks', (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: [
          { id: 'completed-v1', content: '已发布分块', metadata: { publishedIndexVersion: 1 } },
        ],
      },
    })
  );
  await page.route('**/api/documents/*/reindex', (route) => {
    if (route.request().method() !== 'POST') return route.abort();
    const [, id] =
      new URL(route.request().url()).pathname.match(/\/documents\/([^/]+)\/reindex$/) ?? [];
    reindexRequests.push(id);
    if (id === 'failed' && reindexRequests.length === 1) {
      return route.fulfill({ status: 500, json: { code: 1500, msg: '暂时无法提交索引任务' } });
    }
    const document = documents.find((item) => item.id === id);
    if (!document) return route.abort();
    document.indexStatus = 'indexing';
    return route.fulfill({ json: { code: 0, data: { documentId: id, indexStatus: 'indexing' } } });
  });

  await page.goto('/projects/index-actions-fixture/knowledge');
  const row = (title: string) =>
    page
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: title, exact: true }) });

  for (const state of states) {
    const document = row(state.title);
    await expect(document.getByText(state.label, { exact: true })).toBeVisible();
    if (state.id === 'failed' || state.id === 'stale') {
      await expect(document.getByRole('button', { name: '重试索引', exact: true })).toBeVisible();
    } else {
      await expect(document.getByRole('button', { name: /索引|重建/ })).toHaveCount(0);
    }
    await document.getByRole('button', { name: '详情', exact: true }).click();
    await expect(page.getByRole('heading', { name: '文档详情：' + state.title })).toBeVisible();
    await expect(page.getByRole('button', { name: '手动重建', exact: true })).toBeEnabled();
  }
  expect(reindexRequests).toEqual([]);

  const retryFailed = row('失败文档').getByRole('button', { name: '重试索引', exact: true });
  await retryFailed.click();
  await expect(page.locator('.message-error')).toHaveText('暂时无法提交索引任务');
  await expect(retryFailed).toBeEnabled();
  expect(reindexRequests).toEqual(['failed']);
  await retryFailed.click();
  await expect(row('失败文档').getByText('索引中', { exact: true })).toBeVisible();
  await expect(page.locator('.message-ok')).toContainText('索引任务已提交');
  expect(reindexRequests).toEqual(['failed', 'failed']);

  await row('过期文档').getByRole('button', { name: '重试索引', exact: true }).click();
  await expect(row('过期文档').getByText('索引中', { exact: true })).toBeVisible();
  expect(reindexRequests).toEqual(['failed', 'failed', 'stale']);

  await row('已完成文档').getByRole('button', { name: '详情', exact: true }).click();
  await page.getByRole('button', { name: '查看 Chunks', exact: true }).click();
  await expect(page.getByText(/当前文档版本：v2.*索引状态：已索引/)).toBeVisible();
  await page.getByRole('button', { name: '手动重建', exact: true }).click();
  await expect(row('已完成文档').getByText('索引中', { exact: true })).toBeVisible();
  await expect(
    page.getByText(/当前文档版本：v2.*索引状态：索引中.*已发布分块版本：v1/)
  ).toBeVisible();
  expect(reindexRequests).toEqual(['failed', 'failed', 'stale', 'completed']);

  await page.getByRole('button', { name: '新建文档', exact: true }).click();
  const createModal = page.getByRole('dialog', { name: '新建文档' });
  await createModal.getByLabel('文档标题').fill(authoredDocument.title);
  await createModal.getByLabel('文档内容').fill(authoredDocument.content);
  await createModal.getByRole('button', { name: '创建文档', exact: true }).click();
  const authoredRow = row(authoredDocument.title);
  await expect(authoredRow.getByText('待索引', { exact: true })).toBeVisible();

  await authoredRow.getByRole('button', { name: '编辑', exact: true }).click();
  const editModal = page.getByRole('dialog', { name: '编辑文档' });
  await editModal.getByLabel('文档内容').fill('重新保存的正文');
  await editModal.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(editModal).not.toBeVisible();
  await expect(authoredRow.getByText('v2', { exact: true })).toBeVisible();
  await expect(authoredRow.getByText('待索引', { exact: true })).toBeVisible();
  await authoredRow.getByRole('button', { name: '展开预览', exact: true }).click();
  await expect(authoredRow.getByText('重新保存的正文', { exact: true })).toBeVisible();

  expect(saveRequests).toEqual([
    { title: authoredDocument.title, content: '待索引的正文', docType: 'other', personaId: null },
    { title: authoredDocument.title, content: '重新保存的正文', docType: 'other', personaId: null },
  ]);
  expect(reindexRequests).toEqual(['failed', 'failed', 'stale', 'completed']);
});
