import { expect, test } from '@playwright/test';

test('按场操作贯穿生成检查修复，下一场独立并保持选区外原文', async ({ page }) => {
  const projectId = 'scene-usage-fixture';
  const base = `**/api/projects/${projectId}`;
  const chapter = {
    chapterNo: 1,
    title: '测试章节',
    content: '前文原样。第一场正文。后文原样。',
    summary: '',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const calls: Array<{ kind: string; body: Record<string, unknown> }> = [];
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
          knowledge: { chapters: [chapter], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/workbench/*`, async (route) => {
    const kind = route.request().url().split('/').pop()!;
    calls.push({ kind, body: route.request().postDataJSON() });
    if (kind === 'review')
      return route.fulfill({ json: { code: 0, data: { items: [], traceId: 'test' } } });
    const text = kind === 'fix-span' ? '修正' : '新的场景正文';
    return route.fulfill({
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ event: 'content', data: text })}\n\ndata: ${JSON.stringify({ event: 'end', finalDraftText: text })}\n\n`,
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '按场成稿' }).first().click();
  const dialog = page.locator('.ant-modal').filter({ hasText: '冻结正文（划选范围）' });
  await dialog.locator('#scene-workbench-instruction').fill('整理这一场');
  const original = dialog.locator('#scene-workbench-frozen');
  await original.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(5, 11);
    el.dispatchEvent(new Event('select', { bubbles: true }));
  });
  await dialog.getByRole('button', { name: '生成范围成稿' }).click();
  await expect(dialog.locator('#scene-workbench-draft')).toHaveValue('新的场景正文');
  await expect(dialog.locator('.preview-text')).toHaveText('前文原样。新的场景正文后文原样。');
  await dialog.getByRole('button', { name: '检查', exact: true }).click();
  await expect(dialog.getByText('没有需要修复的条目。')).toBeVisible();
  await dialog.locator('#scene-workbench-draft').evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(0, 2);
    el.dispatchEvent(new Event('select', { bubbles: true }));
  });
  await dialog.getByPlaceholder('例如：把拍打改成拍桌沿，只改这一句。').fill('修正');
  await dialog.getByRole('button', { name: '只改选区' }).click();
  await expect.poll(() => calls.length).toBe(3);
  expect(calls.map((x) => x.kind)).toEqual(['draft', 'review', 'fix-span']);
  expect(calls[0]!.body.operationId).toBe(calls[1]!.body.operationId);
  expect(calls[0]!.body.operationId).toBe(calls[2]!.body.operationId);
  await expect(dialog.locator('#scene-workbench-draft')).toHaveValue('修正场景正文');
  await original.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(11, 16);
    el.dispatchEvent(new Event('select', { bubbles: true }));
  });
  await dialog.getByRole('button', { name: '生成范围成稿' }).click();
  await expect.poll(() => calls.length).toBe(4);
  expect(calls[3]!.body.operationId).not.toBe(calls[0]!.body.operationId);
});
