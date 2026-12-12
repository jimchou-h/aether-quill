import { expect, test } from '@playwright/test';

test('retains the form and the submitted outline task across project pages', async ({ page }) => {
  const id = 'writing-session-fixture';
  const base = `**/api/projects/${id}`;
  const drafts: Array<{ task: Record<string, unknown>; confirmedOutlineText?: string }> = [];
  const outlines: Array<Record<string, unknown>> = [];
  const saved: Array<Record<string, unknown>> = [];
  const afterSave: Array<Record<string, unknown>> = [];
  page.on('dialog', (dialog) => dialog.accept());
  await page.addInitScript(() => localStorage.setItem('token', 'writing-session-fixture'));
  await page.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '写作会话' },
          knowledge: { outlineSummary: '', chapters: [] },
          settings: { updatePersonaOnSave: false },
          personas: [],
        },
      },
    })
  );
  await page.route(`${base}/documents`, (route) => route.fulfill({ json: { code: 0, data: [] } }));
  await page.route(`${base}/knowledge`, (route) =>
    route.fulfill({ json: { code: 0, data: { outlineSummary: '', chapters: [] } } })
  );
  await page.route(`${base}/prompt-config`, (route) =>
    route.fulfill({ json: { code: 0, data: { systemPromptText: '第三人称' } } })
  );
  await page.route(`${base}/context`, (route) => route.fulfill({ json: { ok: true } }));
  await page.route(`${base}/knowledge/chapters`, (route) => {
    saved.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        code: 0,
        data: {
          chapterNo: 7,
          title: '第7章',
          content: '作者修改后的正文\n第二段',
          pendingActions: [{ type: 'persona', label: '更新人物', estimatedTokens: 1 }],
        },
      },
    });
  });
  await page.route(`${base}/knowledge/chapters/7/after-save`, (route) => {
    afterSave.push(route.request().postDataJSON());
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"done","completed":true}\n\n',
    });
  });
  await page.route(`${base}/write-context-readiness?*`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          chapterNo: 7,
          priorChapterExists: false,
          priorChaptersMissingSummary: [],
          priorChapterMissingPersonaStates: [],
          recommendedActions: [],
        },
      },
    })
  );
  await page.route('**/api/preview-retrieval', (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          items: [
            { id: 'doc-a', pool: 'other_docs', title: '证据甲', preview: '甲', selected: true },
            { id: 'doc-b', pool: 'other_docs', title: '证据乙', preview: '乙', selected: true },
          ],
          tokenUsed: 0,
          tokenBudget: 1000,
        },
      },
    })
  );
  await page.route(`${base}/write/outline`, (route) => {
    outlines.push(route.request().postDataJSON());
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"end","outlineText":"作者确认的大纲","outlineId":"outline-7","evidenceSelection":{"includedIds":["doc-a"],"unavailableIds":[],"unknownIds":[]}}\n\n',
    });
  });
  await page.route('**/api/generate/draft', (route) => {
    drafts.push(route.request().postDataJSON());
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"content","text":"流式片段"}\n\ndata: {"event":"end","finalText":"最终正文"}\n\n',
    });
  });

  await page.goto(`/projects/${id}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('spinbutton', { name: /章节号/ }).fill('7');
  await page.getByRole('textbox', { name: '本章目标' }).fill('寻找失落的信');
  await page.getByRole('textbox', { name: /叙事视角/ }).fill('林策第一人称');
  await page
    .getByRole('link', { name: /知识库/ })
    .first()
    .click();
  await page
    .getByRole('link', { name: /工作台/ })
    .first()
    .click();
  await expect(page.getByRole('spinbutton', { name: /章节号/ })).toHaveValue('7');
  await expect(page.getByRole('textbox', { name: '本章目标' })).toHaveValue('寻找失落的信');
  await expect(page.getByRole('textbox', { name: /叙事视角/ })).toHaveValue('林策第一人称');

  await page.getByRole('button', { name: /生成章节大纲/ }).click();
  await page.getByRole('checkbox', { name: /证据乙/ }).uncheck();
  await page
    .getByRole('dialog', { name: '检索预览' })
    .getByRole('button', { name: /取\s*消/ })
    .click();
  expect(outlines).toHaveLength(0);
  await page.getByRole('button', { name: /生成章节大纲/ }).click();
  await page.getByRole('checkbox', { name: /证据乙/ }).uncheck();
  await page.getByRole('button', { name: '确认并生成' }).click();
  await expect.poll(() => outlines.at(-1)?.selectedEvidenceIds).toEqual(['doc-a']);
  await expect(page.getByText('已确认带入 1 项材料。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '确认大纲', exact: true }).click();
  await page.getByRole('textbox', { name: '本章目标' }).fill('未提交的新目标');
  await page
    .getByRole('link', { name: /知识库/ })
    .first()
    .click();
  await page
    .getByRole('link', { name: /工作台/ })
    .first()
    .click();
  await expect(page.getByRole('textbox', { name: '本章目标' })).toHaveValue('未提交的新目标');
  await page.getByRole('button', { name: '生成正文', exact: true }).click();
  await page.getByRole('checkbox', { name: /证据甲/ }).uncheck();
  await page
    .getByRole('dialog', { name: '检索预览' })
    .getByRole('button', { name: /取\s*消/ })
    .click();
  expect(drafts).toHaveLength(0);
  await page.getByRole('button', { name: '生成正文', exact: true }).click();
  await page.getByRole('checkbox', { name: /证据甲/ }).uncheck();
  await page.getByRole('button', { name: '确认并生成' }).click();
  await expect
    .poll(() => drafts.at(-1))
    .toMatchObject({
      task: {
        chapterNo: 7,
        goal: '寻找失落的信',
        pov: '林策第一人称',
        selectedEvidenceIds: ['doc-b'],
      },
      confirmedOutlineText: '作者确认的大纲',
    });
  const editor = page.getByRole('textbox', { name: '编辑正文草稿' });
  await expect(editor).toHaveValue('最终正文');
  await editor.fill('作者修改后的正文\n第二段');
  await page.getByRole('button', { name: '重新生成正文', exact: true }).click();
  await page.getByRole('button', { name: '保留草稿', exact: true }).click();
  await expect(editor).toHaveValue('作者修改后的正文\n第二段');
  expect(drafts).toHaveLength(1);
  await page.getByRole('tab', { name: /章节大纲/ }).click();
  await page.getByRole('tab', { name: /正文草稿/ }).click();
  await expect(editor).toHaveValue('作者修改后的正文\n第二段');
  await page
    .getByRole('link', { name: /知识库/ })
    .first()
    .click();
  await page
    .getByRole('link', { name: /工作台/ })
    .first()
    .click();
  await page.getByRole('tab', { name: /正文草稿/ }).click();
  await expect(editor).toHaveValue('作者修改后的正文\n第二段');
  await page.getByRole('button', { name: '接受草稿并保存' }).click();
  await expect
    .poll(() => saved.at(-1))
    .toMatchObject({ chapterNo: 7, content: '作者修改后的正文\n第二段' });
  await expect.poll(() => afterSave.length).toBe(1);
  expect(outlines[0]?.operationId).toMatch(/^[0-9a-f-]{36}$/);
  expect((drafts[0] as unknown as { operationId: string }).operationId).toBe(
    outlines[0]?.operationId
  );
  expect(afterSave[0]?.operationId).toBe(outlines[0]?.operationId);
});
