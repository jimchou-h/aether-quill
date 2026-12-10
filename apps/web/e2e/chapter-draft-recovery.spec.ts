import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('章节草稿刷新后可恢复，保存失败后保留，再带原始版本保存', async ({ page }) => {
  const projectId = 'chapter-draft-fixture';
  const base = `**/api/projects/${projectId}`;
  const original = {
    chapterNo: 1,
    title: '原始标题',
    content: '原始正文',
    summary: '',
    isLocked: false,
    updatedAt: '2026-01-01T00:00:00Z',
  };
  let chapter = { ...original };
  const requests: Array<Record<string, unknown>> = [];
  await page.addInitScript(() => localStorage.setItem('token', 'chapter-draft-fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'draft-author', name: '作者' } } })
  );
  await page.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '草稿测试' },
          knowledge: { chapters: [chapter], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters`, (route) => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1)
      return route.fulfill({ status: 409, json: { code: 1307, message: '版本冲突' } });
    chapter = {
      ...chapter,
      title: String(requests[1].title),
      content: String(requests[1].content),
    };
    return route.fulfill({
      json: { code: 0, data: { contentChanged: false, pendingActions: [] } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#chapter-title-input').fill('修改后的标题');
  await page.locator('textarea.field-textarea').last().fill('修改后的正文');
  await expect(page.getByText('已暂存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '恢复草稿' }).first().click();
  await expect(page.locator('#chapter-title-input')).toHaveValue('修改后的标题');
  await expect(page.locator('textarea.field-textarea').last()).toHaveValue('修改后的正文');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator('textarea.field-textarea').last()).toHaveValue('修改后的正文');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({
    chapterNo: 1,
    title: '修改后的标题',
    content: '修改后的正文',
    expectedEditBasis: { title: '原始标题', contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
});

test('同一章节的两个标签页保留各自的草稿，旧标签保存遇到可核对的版本冲突', async ({
  context,
  page,
}) => {
  const url = '/projects/two-drafts/chapters';
  const base = '**/api/projects/two-drafts';
  let chapter = {
    chapterNo: 1,
    title: '原标题',
    content: '最早的正文',
    summary: '',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  await context.addInitScript(() => localStorage.setItem('token', 'two-drafts-fixture'));
  await context.route('**/api/**', (route) => route.abort());
  await context.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'shared-author', name: '作者' } } })
  );
  await context.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '并发草稿' },
          knowledge: { chapters: [chapter], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await context.route(`${base}/knowledge/chapters`, (route) => {
    const request = route.request().postDataJSON();
    const currentHash = createHash('sha256').update(chapter.content).digest('hex');
    if (
      request.expectedEditBasis?.title !== chapter.title ||
      request.expectedEditBasis?.contentHash !== currentHash
    ) {
      return route.fulfill({ status: 409, json: { code: 1307, message: '版本冲突' } });
    }
    chapter = { ...chapter, title: request.title, content: request.content };
    return route.fulfill({ json: { code: 0, data: { ...chapter, pendingActions: [] } } });
  });
  const second = await context.newPage();
  for (const tab of [page, second]) {
    await tab.goto(url);
    await tab.getByRole('button', { name: '编辑', exact: true }).click();
  }
  const editor = (tab: typeof page) => tab.locator('textarea.field-textarea').last();
  await editor(page).fill('甲标签的改稿');
  await editor(second).fill('乙标签的改稿');
  for (const tab of [page, second])
    await expect(tab.getByText('已暂存', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => chapter.content).toBe('甲标签的改稿');
  await second.getByRole('button', { name: '保存', exact: true }).click();
  await expect(second.getByText('查看服务器已保存版本', { exact: true })).toBeVisible();
  await expect(editor(second)).toHaveValue('乙标签的改稿');
  await second.reload();
  await second.getByText('已保存章节有变化，查看两份正文').click();
  await expect(second.getByText('甲标签的改稿', { exact: true }).first()).toBeVisible();
  await expect(second.getByText('乙标签的改稿', { exact: true })).toBeVisible();
  await second.getByRole('button', { name: '以当前版本为基准恢复草稿' }).click();
  await expect(editor(second)).toHaveValue('乙标签的改稿');
  expect(chapter.content).toBe('甲标签的改稿');
});
