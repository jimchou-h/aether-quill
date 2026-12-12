import { expect, test } from '@playwright/test';

test('摘要旁读取并更新指定章的人物状态，切章及失败不丢摘要草稿', async ({ page }) => {
  const base = '**/api/projects/persona-fixture';
  const chapters = [1, 2, 3].map((chapterNo) => ({
    chapterNo,
    title: `章节${chapterNo} 林月`,
    content: chapterNo === 3 ? '' : `正文${chapterNo}`,
    contentHash: `hash${chapterNo}`,
    summary: '情节：原情节\n人物：原人物\n未收线：原伏笔',
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  const state = (chapterNo: number, hash: string, summaryLine: string) => ({
    chapterNo,
    appeared: true,
    sourceContentHash: hash,
    summaryLine,
    snapshot: {},
    updatedAt: '',
  });
  const initialState = `受伤\n位置：${'NorthGate'.repeat(20)}`;
  let personas = [
    {
      id: 'p1',
      name: '沈砚',
      profile: '',
      state: '最新',
      status: 'draft',
      relationEventIds: [],
      appearedChapterNos: [1, 2],
      lastAppearedChapterNo: 2,
      chapterStates: [state(1, 'hash1', initialState)],
      createdAt: '',
      updatedAt: '',
    },
  ];
  personas.push({
    ...personas[0]!,
    id: 'p2',
    name: '林月',
    appearedChapterNos: [],
    lastAppearedChapterNo: 0,
    chapterStates: [],
  });
  let reads = 0;
  let sent: unknown;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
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
          knowledge: { chapters, outlineSummary: '' },
          settings: {},
          personas,
        },
      },
    })
  );
  await page.route(`${base}/personas`, (route) => {
    reads++;
    return reads === 1
      ? route.fulfill({ status: 500, json: { code: 1500, message: '失败' } })
      : route.fulfill({ json: { code: 0, data: personas } });
  });
  await page.route(`${base}/knowledge/chapters/1/after-save`, async (route) => {
    sent = route.request().postDataJSON();
    await pending;
    personas = [{ ...personas[0]!, chapterStates: [state(1, 'hash1', '痊愈')] }];
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"error","message":"部分人物失败"}\n\ndata: {"event":"done","completed":false}\n\n',
    });
  });
  await page.route(`${base}/relation-events`, (route) =>
    route.fulfill({ json: { code: 0, data: [] } })
  );
  await page.route(`${base}/documents`, (route) => route.fulfill({ json: { code: 0, data: [] } }));
  await page.goto('/projects/persona-fixture/chapters');
  const panel = page.getByTestId('chapter-persona-states');
  await expect(panel).toContainText('读取失败');
  await panel.getByRole('button', { name: '重试' }).click();
  await page.getByRole('tab').filter({ hasText: '章节1' }).click();
  const stateRow = panel.getByRole('listitem').filter({ hasText: '沈砚' });
  await expect(stateRow.getByText('本章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('受伤')).toBeVisible();
  await expect(panel).not.toContainText('林月');

  const desktopViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(panel.getByRole('button', { name: '更新本章人物状态' })).toBeVisible();
  await expect
    .poll(() => stateRow.evaluate((row) => row.scrollWidth <= row.clientWidth))
    .toBe(true);
  await page.setViewportSize(desktopViewport);

  await page.getByTestId('summary-edit').click();
  await page.getByTestId('summary-plot').fill('尚未保存');
  await panel.getByRole('button', { name: '更新本章人物状态' }).press('Enter');
  await expect.poll(() => sent).toEqual({ actions: ['persona'], expectedContentHash: 'hash1' });
  await expect(page.getByTestId('summary-plot')).toHaveValue('尚未保存');
  await expect(panel.getByRole('button', { name: '更新中…' })).toBeDisabled();
  await page.getByRole('tab').filter({ hasText: '章节2' }).click();
  await expect(stateRow.getByText('沿用第1章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('受伤')).toBeVisible();
  await expect(panel.getByRole('button', { name: '更新本章人物状态' })).toBeDisabled();
  release();
  await expect(stateRow.getByText('沿用第1章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('痊愈', { exact: true })).toBeVisible();
  await page.getByRole('tab').filter({ hasText: '章节1' }).click();
  await expect(stateRow.getByText('本章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('痊愈', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 320, height: 680 });
  await page.getByRole('tab').filter({ hasText: '章节3' }).click();
  await expect(panel.getByRole('button', { name: '更新本章人物状态' })).toBeDisabled();
  await expect(panel.getByText('保存正文后可更新人物状态。')).toBeVisible();
  await expect
    .poll(() => panel.evaluate((element) => element.scrollWidth <= element.clientWidth))
    .toBe(true);
  await page.setViewportSize(desktopViewport);

  await page.goto('/projects/persona-fixture/personas');
  await page.getByLabel('人物状态查看').selectOption('2');
  await expect(page.getByText('沿用第1章快照（截至第2章）')).toBeVisible();
  await expect(page.getByText('痊愈')).toBeVisible();
});
