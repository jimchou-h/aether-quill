import { expect, test } from '@playwright/test';

test('手改转场段后补充状态，选择服务端时间线并提交可核对依据', async ({ page }) => {
  const projectId = 'timeline-review';
  const base = `**/api/projects/${projectId}`;
  let sent: Record<string, unknown> | undefined;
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
    pending: '旧状态',
    changes: [],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 2,
    timelineOptions: [
      { id: 'past', label: '转场前（锚点：三年后）' },
      { id: 'present', label: '转场后（锚点：三年后）' },
    ],
  };
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { code: 0, data: session } });
    sent = route.request().postDataJSON();
    return route.fulfill({
      json: {
        code: 0,
        data: {
          ...session,
          revision: 2,
          confirmed: ['三年后钥匙在周衡手里'],
          pending: '下一段',
          timelineOptions: [],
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
  await expect(dialog.locator('textarea').last()).toHaveValue('旧状态');
  await dialog.locator('textarea').last().fill('三年后钥匙在周衡手里');
  await dialog.getByRole('button', { name: '补充状态' }).click();
  await dialog.getByLabel('状态对象').fill('钥匙');
  await dialog.getByLabel('状态依据').fill('钥匙在周衡手里');
  await dialog.getByLabel('状态值').fill('周衡');
  const confirm = dialog.getByRole('button', { name: '确认本段并继续' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('状态时间线').selectOption('present');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect.poll(() => sent).toBeDefined();
  expect((sent!.changes as Array<Record<string, unknown>>)[0]).toEqual({
    subject: '钥匙',
    field: 'holder',
    value: '周衡',
    evidence: '钥匙在周衡手里',
    timeline: 'present',
  });
  await expect(dialog.getByLabel('状态时间线')).toHaveCount(0);
});
