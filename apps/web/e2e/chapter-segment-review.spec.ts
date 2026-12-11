import { expect, test } from '@playwright/test';

test('逐段改写在确认后才请求下一段', async ({ page }) => {
  const projectId = 'segment-review-fixture';
  const base = `**/api/projects/${projectId}`;
  const actions: string[] = [];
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
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { code: 0, data: null } });
    const body = route.request().postDataJSON() as {
      action: string;
      text?: string;
      expectedIndex?: number;
      changes?: Array<{ value: string }>;
    };
    actions.push(body.action);
    if (body.action === 'continue') {
      expect(body.text).toBe('钥匙仍在周衡手里');
      expect(body.expectedIndex).toBe(0);
      expect(body.changes?.[0]?.value).toBe('周衡');
    }
    return route.fulfill({
      json: {
        code: 0,
        data:
          body.action === 'start'
            ? {
                id: 'session',
                confirmed: [],
                pending: '钥匙仍在周衡手里',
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
                segmentTotal: 2,
                changes: [],
                stateKnown: true,
              },
      },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('tab').filter({ hasText: '第一章' }).click();
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await dialog.getByRole('button', { name: '直接改写', exact: true }).click();
  await dialog.getByLabel('生成方式').selectOption('review');
  await dialog.getByLabel('文笔优化要求').fill('收紧节奏');
  await dialog.getByRole('button', { name: '直接生成正文' }).click();
  await expect(dialog.locator('textarea').last()).toHaveValue('钥匙仍在周衡手里');
  expect(actions).toEqual(['start']);
  await dialog.getByLabel('状态值').fill('周衡');
  await dialog.getByRole('button', { name: '确认本段并继续' }).click();
  await expect(dialog.locator('textarea').last()).toHaveValue('第二段成稿');
  expect(actions).toEqual(['start', 'continue']);
});
