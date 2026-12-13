import { expect, test, type Page } from '@playwright/test';

async function mockWritingSession(page: Page) {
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
          retrievalStatus: 'degraded',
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
      body: [
        { event: 'content', data: '流式片段' },
        { event: 'end', finalText: drafts.length === 1 ? '最终正文' : '重新生成的正文' },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(''),
    });
  });

  return { id, drafts, outlines, saved, afterSave };
}

test('大纲缺少完成回执时保留片段，重新生成后才可确认', async ({ page }) => {
  const { id } = await mockWritingSession(page);
  let requestCount = 0;
  await page.route(`**/api/projects/${id}/write/outline`, (route) => {
    requestCount++;
    const event =
      requestCount === 1
        ? { event: 'content', data: '仍需重试的大纲片段' }
        : { event: 'end', outlineText: '重试返回的完整大纲', outlineId: 'recovered-outline' };
    return route.fulfill({
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify(event)}\n\n`,
    });
  });
  await page.goto(`/projects/${id}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('spinbutton', { name: /章节号/ }).fill('7');
  await page.getByRole('textbox', { name: '本章目标' }).fill('寻找失落的信');
  const preview = page.getByRole('dialog', { name: '检索预览' });
  await page.getByRole('button', { name: /生成章节大纲/ }).click();
  await preview.getByRole('button', { name: '确认并生成' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '缺少完成回执' }).first()).toBeVisible();
  const outline = page.getByRole('textbox', { name: '大纲内容（可直接编辑）' });
  await expect(outline).toHaveValue('仍需重试的大纲片段');
  const confirm = page.getByRole('button', { name: '确认大纲', exact: true });
  await expect(confirm).toBeDisabled();
  await page.getByRole('button', { name: '重新生成', exact: true }).click();
  await expect(outline).toHaveValue('重试返回的完整大纲');
  expect(requestCount).toBe(2);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByRole('button', { name: '生成正文', exact: true })).toBeEnabled();
});

test('retains the form and the submitted outline task across project pages', async ({ page }) => {
  const { id, drafts, outlines, saved, afterSave } = await mockWritingSession(page);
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
  await expect(page.getByText('向量检索暂不可用', { exact: true })).toBeVisible();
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
  await page.getByRole('button', { name: '重新生成正文', exact: true }).click();
  await page.getByRole('button', { name: '确认替换', exact: true }).click();
  await page.getByRole('button', { name: '确认并生成' }).click();
  await expect(editor).toHaveValue('重新生成的正文');
  expect(drafts).toHaveLength(2);
  expect(drafts[1]?.task.chapterNo).toBe(7);
  expect(saved).toHaveLength(0);

  await editor.fill('作者修改后的正文\n第二段');
  await page.getByRole('button', { name: '接受草稿并保存' }).click();
  await expect
    .poll(() => saved.at(-1))
    .toMatchObject({ chapterNo: 7, content: '作者修改后的正文\n第二段', createOnly: true });
  await expect.poll(() => afterSave.length).toBe(1);
  expect(outlines[0]?.operationId).toMatch(/^[0-9a-f-]{36}$/);
  expect((drafts[0] as unknown as { operationId: string }).operationId).toBe(
    outlines[0]?.operationId
  );
  expect(afterSave[0]?.operationId).toBe(outlines[0]?.operationId);
});

test('工作台生成已有章时记录原基准，保存冲突后保留编辑稿', async ({ page }) => {
  const { id, afterSave } = await mockWritingSession(page);
  const base = `**/api/projects/${id}`;
  const original = {
    chapterNo: 7,
    title: '生成前的标题',
    content: '旧正文',
    contentHash: 'a'.repeat(64),
  };
  const saved: Array<Record<string, unknown>> = [];
  await page.route(`${base}/knowledge`, (route) =>
    route.fulfill({ json: { code: 0, data: { chapters: [original] } } })
  );
  await page.route(`${base}/knowledge/chapters`, (route) => {
    saved.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: { code: 1307, msg: '当前章节已更新，请保留草稿并重新核对' },
    });
  });

  await page.goto(`/projects/${id}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('spinbutton', { name: /章节号/ }).fill('7');
  await page.getByRole('textbox', { name: '本章目标' }).fill('寻找失落的信');
  await page.getByRole('button', { name: /生成章节大纲/ }).click();
  await page.getByRole('button', { name: '确认并生成' }).click();
  await page.getByRole('button', { name: '确认大纲', exact: true }).click();
  await page.getByRole('button', { name: '生成正文', exact: true }).click();
  await page.getByRole('button', { name: '确认并生成' }).click();

  const editor = page.getByRole('textbox', { name: '编辑正文草稿' });
  await expect(editor).toHaveValue('最终正文');
  await editor.fill('作者编辑的工作稿');
  await page.getByRole('button', { name: '接受草稿并保存' }).click();

  await expect(page.getByText(/当前章节已更新，请保留草稿并重新核对/).first()).toBeVisible();
  await expect(editor).toBeEditable();
  await expect(editor).toHaveValue('作者编辑的工作稿');
  expect(saved).toMatchObject([
    {
      chapterNo: 7,
      content: '作者编辑的工作稿',
      writeSource: 'accepted-draft',
      expectedEditBasis: { title: original.title, contentHash: original.contentHash },
    },
  ]);
  expect(afterSave).toHaveLength(0);
});

test('长正文流在窄屏滚动和切换标签后仍只有一个键盘可达的中断入口', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 540 });
  const { id, saved, afterSave } = await mockWritingSession(page);
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    let abortCount = 0;
    Object.defineProperty(window, 'workbenchDraftAbortCount', { get: () => abortCount });

    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.endsWith('/api/generate/draft')) {
        return originalFetch(input, init);
      }

      init?.signal?.addEventListener('abort', () => {
        abortCount += 1;
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const text = Array.from(
            { length: 32 },
            (_, index) => `第 ${index + 1} 段还在生成。雨水沿着檐角落进旧巷。`
          ).join('\n\n');
          const eventData = JSON.stringify({ event: 'content', data: text });
          controller.enqueue(new TextEncoder().encode(`data: ${eventData}\n\n`));
        },
      });
      return Promise.resolve(
        new Response(stream, {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      );
    };
  });

  await page.goto(`/projects/${id}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('spinbutton', { name: /章节号/ }).fill('7');
  await page.getByRole('textbox', { name: '本章目标' }).fill('寻找失落的信');
  await page.getByRole('button', { name: /生成章节大纲/ }).click();
  await page.getByRole('button', { name: '确认并生成' }).click();
  await page.getByRole('button', { name: '确认大纲', exact: true }).click();
  await page.getByRole('button', { name: '生成正文', exact: true }).click();
  await page.getByRole('button', { name: '确认并生成' }).click();

  await expect(page.getByText('第 32 段还在生成。雨水沿着檐角落进旧巷。')).toBeVisible();
  const interrupt = page.getByRole('button', { name: '中断', exact: true });
  await expect(interrupt).toHaveCount(1);
  await expect(interrupt).toBeEnabled();

  const draftTab = page.getByRole('tab', { name: /正文草稿/ });
  await draftTab.focus();
  const initialScroll = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(initialScroll);
  await page.keyboard.press('Tab');
  await expect(interrupt).toBeFocused();
  await expect(interrupt).toBeInViewport();

  const outlineTab = page.getByRole('tab', { name: /章节大纲/ });
  await outlineTab.click();
  await expect(outlineTab).toHaveAttribute('aria-selected', 'true');
  await expect(draftTab).toContainText('生成中');
  await expect(interrupt).toHaveCount(1);
  await expect(interrupt).toBeEnabled();
  await draftTab.focus();
  await page.keyboard.press('Tab');
  await expect(interrupt).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(interrupt).toHaveCount(0);
  await expect(outlineTab).toHaveAttribute('aria-selected', 'true');
  await draftTab.click();
  await expect(page.getByText('正文生成已中断', { exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as Window & { workbenchDraftAbortCount?: number }).workbenchDraftAbortCount
    )
  ).toBe(1);
  expect(saved).toHaveLength(0);
  expect(afterSave).toHaveLength(0);
});
