import { expect, test } from '@playwright/test';

test('按场操作贯穿生成检查修复，下一场独立并保持选区外原文', async ({ page }) => {
  const projectId = 'scene-usage-fixture';
  const base = `**/api/projects/${projectId}`;
  const prefix = '前文原样。';
  const scene = '第一场正文。' + '人物在庭院中交谈，风吹过树梢。'.repeat(120);
  const suffix = '后文原样。';
  const draft = '新的场景正文' + '\n人物继续说话，风声穿过庭院。'.repeat(120);
  const sceneStart = prefix.length;
  const sceneEnd = sceneStart + scene.length;
  const chapter = {
    chapterNo: 1,
    title: '测试章节',
    content: prefix + scene + suffix,
    summary: '',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const calls: Array<{ kind: string; body: Record<string, unknown> }> = [];
  let fixAttempt = 0;
  let releaseFix!: () => void;
  const heldFix = new Promise<void>((resolve) => {
    releaseFix = resolve;
  });
  let holdNextDraft = false;
  let releaseDraft!: () => void;
  const heldDraft = new Promise<void>((resolve) => {
    releaseDraft = resolve;
  });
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
    if (kind === 'draft' && holdNextDraft) await heldDraft;
    if (kind === 'fix-span') {
      fixAttempt++;
      if (fixAttempt === 1) await heldFix;
      if (fixAttempt === 2) return route.fulfill({ status: 500, body: 'fixture failure' });
    }
    if (kind === 'review')
      return route.fulfill({ json: { code: 0, data: { items: [], traceId: 'test' } } });
    const text = kind === 'plan' ? '创编方案' : kind === 'fix-span' ? '修正' : draft;
    return route.fulfill({
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ event: 'content', data: text })}\n\ndata: ${JSON.stringify({ event: 'end', finalDraftText: text, planText: text })}\n\n`,
    });
  });
  let applied: Record<string, unknown> | undefined;
  let applications = 0;
  await page.route(`${base}/knowledge/chapters/1/optimize/apply`, (route) => {
    applications++;
    applied = route.request().postDataJSON();
    return route.fulfill({
      json: { code: 0, data: { chapter: { ...chapter, content: applied!.draftText } } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('button', { name: '更多', exact: true }).click();
  const sceneAction = page.getByRole('button', { name: '按场成稿', exact: true });
  const purpose = '划选一场生成成稿，保留选区外原文。';
  await expect(page.getByText(purpose, { exact: true })).toBeVisible();
  await expect(sceneAction).toHaveAccessibleDescription(purpose);
  await sceneAction.click();
  const dialog = page.locator('.ant-modal').filter({ hasText: '冻结正文（划选范围）' });
  await dialog.getByRole('radio', { name: '按场创编', exact: true }).check();
  await expect(dialog.getByRole('button', { name: '生成创编方案', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '确认方案', exact: true })).toBeDisabled();
  await dialog.locator('#scene-workbench-instruction').fill('整理这一场');
  const original = dialog.locator('#scene-workbench-frozen');
  await original.evaluate(
    (el: HTMLTextAreaElement, [start, end]) => {
      el.setSelectionRange(start, end);
      el.dispatchEvent(new Event('select', { bubbles: true }));
    },
    [sceneStart, sceneEnd]
  );
  expect(
    await original.evaluate((el: HTMLTextAreaElement) =>
      el.value.slice(el.selectionStart, el.selectionEnd)
    )
  ).toBe(scene);
  await dialog.getByRole('button', { name: '生成创编方案' }).click();
  const plan = dialog.locator('#scene-workbench-plan');
  await expect(plan).toHaveValue('创编方案');
  await plan.fill('编辑后的创编方案');
  await dialog.getByRole('button', { name: '确认方案' }).click();
  await expect(dialog.getByText('方案已确认', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '生成范围成稿' }).click();
  await expect(dialog.locator('.diff-pane--original')).toHaveText(scene);
  await expect(dialog.locator('.diff-pane--draft')).toHaveText(draft);
  const comparison = dialog.locator('.diff-pane--draft');
  const comparedOriginal = dialog.locator('.diff-pane--original');
  const comparedOriginalTop = await comparedOriginal.evaluate((pane) => {
    pane.scrollTop = 240;
    return pane.scrollTop;
  });
  expect(comparedOriginalTop).toBeGreaterThan(0);
  const compareScroll = await comparison.evaluate((el) => {
    el.scrollTop = el.scrollHeight * 0.5;
    return el.scrollTop;
  });
  expect(compareScroll).toBeGreaterThan(100);
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  const editor = dialog.locator('#scene-workbench-draft');
  await expect.poll(() => editor.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  const editorScroll = await editor.evaluate((el) => el.scrollTop);
  expect(Math.abs(editorScroll - compareScroll)).toBeLessThan(80);
  const selectionTop = await original.evaluate((pane) => {
    pane.scrollTop = 430;
    return pane.scrollTop;
  });
  expect(selectionTop).toBeGreaterThan(comparedOriginalTop);
  await dialog.getByRole('button', { name: '差异对照', exact: true }).click();
  await expect.poll(() => comparison.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  expect(Math.abs((await comparison.evaluate((el) => el.scrollTop)) - editorScroll)).toBeLessThan(
    80
  );
  await expect
    .poll(() => comparedOriginal.evaluate((pane) => pane.scrollTop))
    .toBe(comparedOriginalTop);
  await dialog.getByText('整章预览（范围外为冻结原文）').click();
  await expect(dialog.locator('.preview-text')).toHaveText(prefix + draft + suffix);
  await dialog.getByRole('button', { name: '检查', exact: true }).click();
  await expect(dialog.getByText('没有需要修复的条目。')).toBeVisible();
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  await expect.poll(() => original.evaluate((pane) => pane.scrollTop)).toBe(selectionTop);
  const selectDraft = async () => {
    await dialog.locator('#scene-workbench-draft').evaluate((el: HTMLTextAreaElement) => {
      el.setSelectionRange(0, 2);
      el.dispatchEvent(new Event('select', { bubbles: true }));
    });
  };
  await selectDraft();
  await dialog.getByPlaceholder('在成稿中划选句子，例如：把拍打改成拍桌沿').fill('修正');
  try {
    await dialog.getByRole('button', { name: '只改选区' }).click();
    await expect.poll(() => fixAttempt).toBe(1);
    const interruptFix = dialog.getByRole('button', { name: '中断', exact: true });
    await expect(interruptFix).toHaveCount(1);
    await interruptFix.click();
    await expect(dialog.locator('.diff-pane--draft')).toHaveText(draft);
  } finally {
    releaseFix();
  }
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  await selectDraft();
  await dialog.getByRole('button', { name: '只改选区' }).click();
  await expect.poll(() => fixAttempt).toBe(2);
  await expect(dialog.locator('.diff-pane--draft')).toHaveText(draft);
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  await selectDraft();
  await dialog.getByRole('button', { name: '只改选区' }).click();
  await expect.poll(() => fixAttempt).toBe(3);
  expect(calls.map((x) => x.kind)).toEqual([
    'plan',
    'draft',
    'review',
    'fix-span',
    'fix-span',
    'fix-span',
  ]);
  expect(calls[1]!.body.planText).toBe('编辑后的创编方案');
  expect(calls[0]!.body.operationId).toBe(calls[1]!.body.operationId);
  expect(calls[1]!.body.operationId).toBe(calls[2]!.body.operationId);
  expect(calls[1]!.body.operationId).toBe(calls[5]!.body.operationId);
  await expect(dialog.locator('.diff-pane--draft')).toHaveText('修正' + draft.slice(2));
  await dialog.getByRole('button', { name: '调整选区' }).click();
  await original.evaluate(
    (el: HTMLTextAreaElement, [start, end]) => {
      el.setSelectionRange(start, end);
      el.dispatchEvent(new Event('select', { bubbles: true }));
    },
    [sceneEnd, sceneEnd + suffix.length]
  );
  await dialog.getByRole('radio', { name: '日常文笔', exact: true }).check();
  await dialog.getByRole('button', { name: '生成范围成稿' }).click();
  await expect.poll(() => calls.length).toBe(7);
  expect(calls[6]!.body.operationId).not.toBe(calls[0]!.body.operationId);
  await expect(dialog.locator('.diff-pane--original')).toHaveText(suffix);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.locator('.diff-pane--draft')).toBeVisible();
  await dialog.getByRole('button', { name: '调整选区' }).click();
  await expect(original).toBeVisible();
  expect(
    await dialog
      .locator('.rewrite-workspace')
      .evaluate((workbench) => workbench.scrollWidth <= workbench.clientWidth)
  ).toBe(true);
  await original.evaluate(
    (el: HTMLTextAreaElement, [start, end]) => {
      el.setSelectionRange(start, end);
      el.dispatchEvent(new Event('select', { bubbles: true }));
    },
    [sceneStart, sceneEnd]
  );
  await dialog.getByRole('button', { name: '替换本场正文' }).click();
  const confirmApply = page.getByRole('button', { name: '确认应用', exact: true });
  await expect(confirmApply).toBeVisible();
  expect(applications).toBe(0);
  await confirmApply.click();
  await expect.poll(() => applied).toBeDefined();
  expect(applied!.draftText).toBe(prefix + scene + draft);
  expect(applied!.expectedChapterUpdatedAt).toBe(chapter.updatedAt);

  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await page.getByRole('button', { name: '按场成稿' }).first().click();
  await dialog.locator('#scene-workbench-instruction').fill('整理这一场');
  await original.evaluate(
    (el: HTMLTextAreaElement, [start, end]) => {
      el.setSelectionRange(start, end);
      el.dispatchEvent(new Event('select', { bubbles: true }));
    },
    [sceneStart, sceneEnd]
  );
  holdNextDraft = true;
  try {
    await dialog.getByRole('button', { name: '生成范围成稿' }).click();
    await expect.poll(() => calls.filter(({ kind }) => kind === 'draft').length).toBe(3);
    const interrupt = dialog.getByRole('button', { name: '中断', exact: true });
    await expect(interrupt).toHaveCount(1);
    await interrupt.click();
    holdNextDraft = false;
    await dialog.getByRole('button', { name: '生成范围成稿' }).click();
    await expect.poll(() => calls.filter(({ kind }) => kind === 'draft').length).toBe(4);
    await expect(dialog.locator('.diff-pane--draft')).toHaveText(draft);
    expect(applications).toBe(1);
  } finally {
    releaseDraft();
  }
});
