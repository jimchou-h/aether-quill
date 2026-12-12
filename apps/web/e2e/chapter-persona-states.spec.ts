import { expect, test } from '@playwright/test';

test('摘要旁读取并更新指定章的人物状态，切章及失败不丢摘要草稿', async ({ page }) => {
  const base = '**/api/projects/persona-fixture';
  const chapters = [1, 2].map((chapterNo) => ({
    chapterNo,
    title: `章节${chapterNo} 林月`,
    content: `正文${chapterNo}`,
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
      chapterStates: [state(1, 'hash1', '受伤')],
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
  await expect(panel).toContainText('本章状态：受伤');
  await expect(panel).not.toContainText('林月');
  await page.getByTestId('summary-edit').click();
  await page.getByTestId('summary-plot').fill('尚未保存');
  await panel.getByRole('button', { name: '更新本章人物状态' }).click();
  await expect.poll(() => sent).toEqual({ actions: ['persona'], expectedContentHash: 'hash1' });
  await expect(page.getByTestId('summary-plot')).toHaveValue('尚未保存');
  await page.getByRole('tab').filter({ hasText: '章节2' }).click();
  await expect(panel).toContainText('沿用第1章状态：受伤');
  await expect(panel.getByRole('button', { name: '更新中…' })).toBeDisabled();
  release();
  await expect(panel).toContainText('沿用第1章状态：痊愈');
  await page.getByRole('tab').filter({ hasText: '章节1' }).click();
  await expect(panel).toContainText('本章状态：痊愈');
  await page.goto('/projects/persona-fixture/personas');
  await page.getByLabel('人物状态查看').selectOption('2');
  await expect(page.getByText('沿用第1章快照（截至第2章）')).toBeVisible();
  await expect(page.getByText('痊愈')).toBeVisible();
});
