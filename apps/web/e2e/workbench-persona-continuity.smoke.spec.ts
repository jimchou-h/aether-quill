import { expect, test } from '@playwright/test';

test('refreshes persona state before outline generation and carries it into the draft', async ({
  page,
}) => {
  const projectId = 'persona-continuity-fixture';
  const projectUrl = `**/api/projects/${projectId}`;
  const snapshot = {
    chapterNo: 106,
    appeared: true,
    snapshot: { clothing: '只穿里衣', location: '门外' },
    summaryLine: '着装：只穿里衣',
    updatedAt: '2026-12-09T12:00:00.000Z',
  };
  let attempts = 0;
  let ready = false;
  const previews: unknown[] = [];
  const syncedContexts: unknown[] = [];
  await page.addInitScript(() => localStorage.setItem('token', 'persona-continuity-fixture'));
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`${projectUrl}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '章末服装衔接测试' },
          knowledge: {
            outlineSummary: '',
            chapters: [
              {
                chapterNo: 106,
                title: '离开',
                content: '林策脱下黑袍，只穿里衣走出门。',
                summary: '林策离开。',
                updatedAt: '2026-12-09T11:00:00.000Z',
              },
            ],
          },
          settings: { updatePersonaOnSave: false },
          personas: [
            {
              id: 'persona',
              name: '林策',
              profile: '平时披黑袍',
              state: '着装：黑袍',
              status: 'published',
              chapterStates: ready ? [snapshot] : [],
            },
          ],
        },
      },
    })
  );
  await page.route(`${projectUrl}/write-context-readiness?*`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          chapterNo: 107,
          priorChapterExists: true,
          priorChaptersMissingSummary: [],
          priorChapterMissingPersonaStates: ready ? [] : ['林策'],
          recommendedActions: [],
        },
      },
    })
  );
  await page.route(`${projectUrl}/documents`, (route) =>
    route.fulfill({ json: { code: 0, data: [] } })
  );
  await page.route(`${projectUrl}/prompt-config`, (route) =>
    route.fulfill({ json: { code: 0, data: { systemPromptText: '第三人称' } } })
  );
  await page.route(`${projectUrl}/context`, (route) => {
    syncedContexts.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/generate/draft', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"end","finalText":"林策在门外接住了信。"}\n\n',
    })
  );
  await page.route('**/api/preview-retrieval', (route) => {
    previews.push(route.request().postDataJSON().projectCtx.personas);
    return route.fulfill({
      json: { code: 0, data: { items: [], tokenUsed: 0, tokenBudget: 1000 } },
    });
  });
  await page.route(`${projectUrl}/write/outline`, (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"end","outlineText":"林策站在门外，接住信。","outlineId":"outline-107"}\n\n',
    })
  );
  await page.route(`${projectUrl}/knowledge/chapters/106/after-save`, (route) => {
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataJSON()).toEqual({ actions: ['persona'] });
    ready = ++attempts === 2;
    return route.fulfill({
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ event: 'done', completed: ready })}\n\n`,
    });
  });

  await page.goto(`/projects/${projectId}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('spinbutton', { name: /章节号/ }).fill('107');
  await page.getByRole('textbox', { name: '本章目标' }).fill('林策出门后接住递来的信');
  await page.getByRole('button', { name: /生成章节大纲/ }).click();

  const readiness = page.getByRole('dialog', { name: '前文上下文提示' });
  await expect(readiness).toContainText(/106.*林策/);
  await readiness.getByRole('button', { name: '更新上一章人物状态' }).click();
  await expect(page.getByText('第 106 章人物状态未全部更新', { exact: true })).toBeVisible();
  await expect(readiness).toBeVisible();
  expect(previews).toHaveLength(0);

  await readiness.getByRole('button', { name: '更新上一章人物状态' }).click();
  await expect(readiness).toBeHidden();
  await expect(page.getByRole('dialog', { name: '检索预览' })).toBeVisible();
  await expect
    .poll(() => previews.at(-1))
    .toEqual([expect.objectContaining({ name: '林策', chapterStates: [snapshot] })]);
  await page.getByRole('button', { name: '确认并生成' }).click();
  await page.getByRole('button', { name: '确认大纲', exact: true }).click();
  await page.getByRole('button', { name: '生成正文', exact: true }).click();
  await page.getByRole('button', { name: '确认并生成' }).click();
  await expect
    .poll(() => syncedContexts.at(-1))
    .toMatchObject({
      chapters: [{ chapterNo: 106, contentTail: '林策脱下黑袍，只穿里衣走出门。' }],
      personas: [{ name: '林策', chapterStates: [snapshot] }],
    });
});
