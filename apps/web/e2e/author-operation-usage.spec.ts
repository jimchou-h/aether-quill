import { expect, test } from '@playwright/test';

test('刷新后查询对应章节的上次改写用量，不重新生成', async ({ page }) => {
  test.setTimeout(45_000);
  const projectId = 'usage-fixture';
  const base = `**/api/projects/${projectId}`;
  const originalText = Array.from({ length: 100 }, (_, index) => `原文第 ${index + 1} 行。`).join(
    '\n'
  );
  const initialDraft = Array.from({ length: 100 }, (_, index) => `改稿第 ${index + 1} 行。`).join(
    '\n'
  );
  const editedDraft = `${initialDraft}补上的正文。`;
  const reviewQuote = '改稿第 85 行。';
  const reviewOffset = editedDraft.indexOf(reviewQuote);
  let generations = 0;
  let lookups = 0;
  let releasePendingDraft!: () => void;
  const pendingDraft = new Promise<void>((resolve) => (releasePendingDraft = resolve));
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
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
                content: originalText,
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
              {
                chapterNo: 2,
                title: '第二章',
                content: '正文二',
                summary: '',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
          },
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/*/optimize/draft`, async (route) => {
    expect(route.request().postDataJSON().rewriteMode).toBe('direct');
    generations++;
    if (generations > 1) {
      await pendingDraft;
      await route.abort().catch(() => undefined);
      return;
    }
    return route.fulfill({
      contentType: 'text/event-stream',
      body: [
        { event: 'start', traceId: 'draft-trace-1', chapterNo: 1, segmentTotal: 3 },
        { event: 'stage', stage: 'draft_segment', segmentIndex: 1, segmentTotal: 3 },
        { event: 'stage', stage: 'draft_segment', segmentIndex: 3, segmentTotal: 3 },
        { event: 'stage', stage: 'merge_validation' },
        { event: 'end', traceId: 'draft-trace-1', finalDraftText: initialDraft },
      ]
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join(''),
    });
  });
  await page.route(`${base}/author-operations/draft-trace-1/usage`, (route) => {
    lookups++;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          attempts: 2,
          input: { tokens: 100, covered: 2 },
          output: { tokens: null, covered: 0 },
          cache: { tokens: 10, covered: 1 },
        },
      },
    });
  });
  await page.route(`${base}/settings`, (route) =>
    route.fulfill({ json: { code: 0, data: { chapterReviewRulesVersion: 'fixture-v1' } } })
  );
  await page.route(`${base}/knowledge/chapters/1/optimize/ai-review`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          traceId: 'review-trace',
          rulesVersion: 'fixture-v1',
          unverified: [],
          findings: [
            {
              findingId: 'finding-1',
              ruleId: 'rule-1',
              ruleText: '核对原句',
              ruleSignature: 'rule-v1',
              paragraph: 85,
              quote: reviewQuote,
              startOffset: reviewOffset,
              endOffset: reviewOffset + reviewQuote.length,
              reason: '这句需要调整',
              instruction: '',
              confidence: 'high',
              beforeContext: '',
              afterContext: '',
            },
          ],
        },
      },
    })
  );
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('tab').filter({ hasText: '第一章' }).click();
  const optimizeButton = page.getByRole('button', { name: /章节优化|文笔优化/ }).first();
  await optimizeButton.click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  const usageSummary = dialog.getByText('Token 用量', { exact: true });
  const queryUsage = dialog.getByRole('button', { name: '查上次改写用量' });
  await expect(queryUsage).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '生成优化方案', exact: true })).toBeVisible();
  const modeChoices = dialog.getByRole('group', { name: '文笔优化模式' });
  await expect(modeChoices.getByRole('button', { name: '方案改写', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  for (const [label, purpose] of [
    ['方案改写', '先审方案，再按确认的方案改写整章。'],
    ['直接改写', '按要求直接改写整章，支持连续生成或逐段核对。'],
    ['自动循环', '反复检查并改写有缺口的段落，可随时停下。'],
  ]) {
    await expect(modeChoices.getByText(purpose, { exact: true })).toBeVisible();
    await expect(
      modeChoices.getByRole('button', { name: label, exact: true })
    ).toHaveAccessibleDescription(purpose);
  }
  await dialog.getByRole('button', { name: '自动循环', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '开始自动循环', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '方案改写', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '生成优化方案', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '直接改写', exact: true }).click();
  await dialog.getByLabel('文笔优化要求').fill('收紧节奏');
  await dialog.getByRole('button', { name: '直接生成正文' }).click({ timeout: 10_000 });
  const comparison = dialog.locator('.diff-pane--draft');
  await expect(comparison).toHaveText(initialDraft);
  await expect(dialog.getByRole('heading', { name: '优化正文', exact: true })).toBeVisible();
  await comparison.evaluate((pane) => {
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(pane);
    selection.removeAllRanges();
    selection.addRange(range);
    pane.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await expect(comparison).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(initialDraft);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const originalPane = dialog.locator('.workspace-paper--original .original-text');
  const originalTop = await originalPane.evaluate((pane) => (pane.scrollTop = 435));
  const comparisonTop = await comparison.evaluate((pane) => (pane.scrollTop = 620));
  expect(await originalPane.evaluate((pane) => pane.scrollTop)).toBe(originalTop);
  expect(await comparison.evaluate((pane) => pane.scrollTop)).toBe(comparisonTop);
  await comparison.click();
  const editor = dialog.getByRole('textbox', { name: '优化正文（可编辑）' });
  await expect(editor).toBeEditable();
  await expect(editor).toBeFocused();
  await expect.poll(() => editor.evaluate((pane) => pane.scrollTop)).toBe(comparisonTop);
  await expect.poll(() => originalPane.evaluate((pane) => pane.scrollTop)).toBe(originalTop);
  await editor.press('Control+End');
  await page.keyboard.insertText('补上的正文。');
  await expect(editor).toHaveValue(editedDraft);
  const editorTop = await editor.evaluate((pane) => (pane.scrollTop = 810));
  expect(await editor.evaluate((pane) => pane.scrollTop)).toBe(editorTop);
  await dialog.getByRole('button', { name: '差异对照', exact: true }).click();
  await expect(comparison).toHaveText(editedDraft);
  await expect.poll(() => comparison.evaluate((pane) => pane.scrollTop)).toBe(editorTop);
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(editedDraft);
  await expect.poll(() => editor.evaluate((pane) => pane.scrollTop)).toBe(editorTop);
  await dialog.getByRole('button', { name: '差异对照', exact: true }).click();
  await dialog.getByRole('button', { name: 'AI 验收', exact: true }).click();
  await dialog.getByRole('button', { name: '定位原文' }).click();
  await expect(editor).toBeFocused();
  await expect(editor).toBeInViewport();
  await expect
    .poll(() => editor.evaluate((pane) => pane.value.slice(pane.selectionStart, pane.selectionEnd)))
    .toBe(reviewQuote);
  await expect
    .poll(() => editor.evaluate((pane) => pane.scrollTop))
    .toBeGreaterThan(editorTop + 300);
  await usageSummary.click();
  await expect(queryUsage).toBeVisible();
  await expect(
    dialog.getByText('已生成 3 段优化正文，请对比确认', { exact: true }).first()
  ).toBeVisible();
  await expect(dialog.getByText('3/3', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('tab').filter({ hasText: '第一章' }).click();
  await optimizeButton.click();
  await usageSummary.click();
  await queryUsage.click();
  await expect(dialog).toContainText('输入 100（2/2）');
  await expect(dialog).toContainText('输出 未知（0/2）');
  expect(lookups).toBe(1);
  expect(generations).toBe(1);

  try {
    await dialog.getByRole('button', { name: '直接改写', exact: true }).click();
    await dialog.getByLabel('文笔优化要求').fill('调整对白节奏');
    await dialog.getByRole('button', { name: '直接生成正文' }).click();
    await expect.poll(() => generations).toBe(2);
    const progress = dialog.getByRole('status');
    await progress.getByRole('button', { name: '中断', exact: true }).click();

    const interruption = dialog.getByText('已中断文笔优化生成', { exact: true });
    const cancelledProgress = progress.filter({ hasText: '已中断文笔优化生成' });
    await expect(cancelledProgress).toBeVisible();
    await expect(interruption).toHaveCount(1);
    await expect(queryUsage).toBeVisible();
    await cancelledProgress.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(cancelledProgress).toHaveCount(0);
    await expect(interruption).toBeVisible();
    await expect(queryUsage).toBeVisible();
  } finally {
    releasePendingDraft();
  }
});

test('方案改写与自动循环均能生成并返回正文对照', async ({ page }) => {
  const projectId = 'legacy-modes-fixture';
  const base = `**/api/projects/${projectId}`;
  const chapterBase = `${base}/knowledge/chapters/1/optimize`;
  const calls: string[] = [];
  const sse = (frames: object[]) => ({
    contentType: 'text/event-stream',
    body: frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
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
  await page.route(`${chapterBase}/plan`, (route) => {
    calls.push('plan');
    return route.fulfill(sse([{ event: 'end', planId: 'plan-1', planText: '保留情节并收紧节奏' }]));
  });
  await page.route(`${chapterBase}/draft`, (route) => {
    const body = route.request().postDataJSON();
    expect(body.rewriteMode).toBe('from-plan');
    expect(body.planText).toBe('作者修改后的方案');
    calls.push('draft');
    return route.fulfill(
      sse([
        { event: 'start', traceId: 'plan-draft' },
        { event: 'end', finalDraftText: '方案生成正文' },
      ])
    );
  });
  await page.route(`${chapterBase}/continuity-review`, (route) => {
    calls.push('review');
    return route.fulfill(sse([{ event: 'end', hasMaterialGaps: false, reviewText: '' }]));
  });
  await page.route(`${chapterBase}/auto-loop/session`, (route) =>
    route.fulfill({ json: { code: 0, data: null } })
  );
  await page.route(`${chapterBase}/auto-loop`, (route) => {
    calls.push('loop');
    return route.fulfill(
      sse([
        { event: 'start', traceId: 'loop', roundBudget: 1 },
        { event: 'end', finalDraftText: '循环生成正文', stoppedReason: 'budget', roundCount: 1 },
      ])
    );
  });
  await page.goto(`/projects/${projectId}/chapters`);
  const open = () =>
    page
      .getByRole('button', { name: /章节优化|文笔优化/ })
      .first()
      .click();
  await open();
  let dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await dialog.getByLabel('文笔优化要求').fill('优化对白');
  await dialog.getByRole('button', { name: '生成优化方案', exact: true }).click();
  const plan = dialog.getByLabel('当前优化方案（可直接编辑）');
  await expect(plan).toHaveValue('保留情节并收紧节奏');
  await plan.fill('作者修改后的方案');
  await dialog.getByRole('button', { name: '按方案改写并收口' }).click();
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('方案生成正文');
  expect(calls).toEqual(['plan', 'draft', 'review']);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await open();
  dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  await dialog.getByRole('button', { name: '自动循环', exact: true }).click();
  await dialog.getByLabel('文笔优化要求').fill('优化对白');
  await dialog.getByRole('button', { name: '开始自动循环' }).click();
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('循环生成正文');
  await expect(dialog.getByRole('button', { name: '应用循环成稿' })).toBeEnabled();
  expect(calls).toEqual(['plan', 'draft', 'review', 'loop']);
});
