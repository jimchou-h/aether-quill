import { expect, test } from '@playwright/test';

const sse = (data: Record<string, unknown>) => ({
  contentType: 'text/event-stream',
  body: [
    {
      event: 'segment_start',
      pendingOriginal: data.pendingOriginal ?? '原文',
      segmentIndex: ((data.confirmed as string[] | undefined)?.length ?? 0) + 1,
      segmentTotal: data.segmentTotal ?? 2,
      operationId: 'op',
    },
    { event: 'content', data: data.pending ?? '' },
    { event: 'end', data },
  ]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join(''),
});

test('窄屏长段按人物归组转场状态，手改后只提交可核对的依据', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const projectId = 'timeline-review';
  const base = `**/api/projects/${projectId}`;
  const transition = `\n\n${'门外的雨声渐密，院里始终没人说话。'.repeat(128)}\n\n`;
  const originalSegment = `他在门厅里坐下。${transition}三年后，他又回到这座院子。`;
  const chapterText = `${originalSegment}\n\n${'后院的灯光很暗，门前的人等了又等。'.repeat(1350)}`;
  const ending = '三年后林舟回到旧居，钥匙在周衡手里。';
  const firstDraft = `林舟坐在门厅。${transition}${ending}`;
  let sent: Record<string, unknown> | undefined;
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ contentType: 'text/css', body: '' })
  );
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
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
                content: chapterText,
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
    pending: firstDraft,
    pendingOriginal: originalSegment,
    changes: [
      {
        subject: '林舟',
        field: 'posture',
        value: '坐着',
        evidence: '林舟坐在门厅',
        timeline: 'past',
      },
      {
        subject: '林舟',
        field: 'location',
        value: '旧居',
        evidence: '林舟回到旧居',
        timeline: 'present',
      },
    ],
    stateKnown: true,
    inheritedState: '',
    segmentTotal: 2,
    timelineOptions: [
      { id: 'past', label: '转场前（锚点：三年后）' },
      { id: 'present', label: '转场后（锚点：三年后）' },
    ],
  };
  await page.route(`${base}/knowledge/chapters/1/optimize/segment-review{,/stream}`, (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { code: 0, data: session } });
    sent = route.request().postDataJSON();
    return route.fulfill(
      sse({
        ...session,
        revision: 2,
        confirmed: [sent.text],
        pending: '下一段',
        pendingOriginal: '下一段原文',
        changes: [],
        stateKnown: false,
        timelineOptions: [],
      })
    );
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page
    .getByRole('button', { name: /章节优化|文笔优化/ })
    .first()
    .click();
  const dialog = page.locator('.ant-modal').filter({ hasText: /文笔优化/ });
  const states = dialog.getByRole('group', { name: '本段衔接状态' });
  const addState = states.getByRole('button', { name: '补充状态' });
  const addOrResume = states.locator('.segment-state-toolbar button');
  const stateRows = states.locator('.segment-state-row');
  const confirm = dialog.getByRole('button', { name: '确认本段并继续' });
  const skipUnverified = dialog.getByRole('button', { name: '略过待核对状态并继续' });
  const person = states.locator('.segment-state-group').filter({ hasText: '林舟' });
  await expect(person).toHaveCount(1);
  await expect(person.locator('.segment-state-timeline')).toHaveText([
    '转场前（锚点：三年后）',
    '转场后（锚点：三年后）',
  ]);
  const location = person.getByRole('button', { name: /位置.*旧居/ });
  await expect(location).toHaveAttribute('aria-expanded', 'false');
  await location.click();
  await expect(states.locator('.segment-state-row:visible').getByLabel('状态依据')).toHaveValue(
    '林舟回到旧居'
  );
  await location.click();
  await expect(states.locator('.segment-state-row:visible')).toHaveCount(0);
  const comparison = dialog.locator('.diff-pane--draft');
  await expect(comparison).toHaveText(firstDraft);
  const draftTop = await comparison.evaluate((pane) => {
    pane.scrollTop = 480;
    return pane.scrollTop;
  });
  expect(draftTop).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: '原文', exact: true }).click();
  await expect(comparison).toBeHidden();
  await dialog.getByRole('button', { name: '成稿', exact: true }).click();
  await expect.poll(() => comparison.evaluate((pane) => pane.scrollTop)).toBe(draftTop);
  await dialog.getByRole('button', { name: '编辑正文', exact: true }).click();
  const editor = dialog.getByRole('textbox', { name: '优化正文（可编辑）' });
  await expect(editor).toHaveValue(firstDraft);
  await expect.poll(() => editor.evaluate((pane) => pane.scrollTop)).toBe(draftTop);
  await editor.fill('');
  await expect(skipUnverified).toBeDisabled();
  await editor.fill(`守卫声称林舟坐在门厅，那只是他的猜测。${transition}${ending}`);
  await expect(states.getByRole('button', { name: /姿态.*坐着/ })).toBeVisible();
  await expect(confirm).toHaveAccessibleDescription(
    '确认时将沿用所列状态，请核对它们与修改后的正文是否一致。'
  );
  await addState.click();
  await addOrResume.dblclick();
  await expect(stateRows).toHaveCount(3);
  await expect(addOrResume).toHaveText('继续填写');
  await location.click();
  await addOrResume.click();
  const blankSubject = states.locator('.segment-state-row:visible').getByLabel('状态对象');
  await expect(blankSubject).toHaveValue('');
  await expect(blankSubject).toBeFocused();
  await states.getByRole('button', { name: '移除此状态' }).click();
  await expect(stateRows).toHaveCount(2);
  await expect(person.getByRole('button')).toHaveCount(2);
  await addState.click();
  const manualState = states.locator('.segment-state-row:visible');
  await manualState.getByLabel('状态对象').fill('钥匙');
  await manualState.getByLabel('状态依据').fill('钥匙在周衡手里');
  await manualState.getByLabel('状态值').fill('周衡');
  await expect(manualState.getByText('请选择状态所属的时间线。')).toBeVisible();
  await addOrResume.click();
  await expect(stateRows).toHaveCount(3);
  await expect(skipUnverified).toBeEnabled();
  await manualState.getByLabel('状态时间线').selectOption('present');
  await expect(confirm).toBeEnabled();
  const editedText = `林舟站在门厅。${transition}${ending}`;
  await editor.fill(editedText);
  await expect(manualState.getByLabel('状态值')).toHaveValue('周衡');
  await addState.click();
  await expect(stateRows).toHaveCount(4);
  await states.getByRole('button', { name: /姿态.*坐着.*待核对/ }).click();
  const staleState = states.locator('.segment-state-row:visible');
  await expect(staleState.getByText('原句已不在正文中，请更新依据。')).toBeVisible();
  await expect(dialog.getByText('2 条衔接状态待核对。', { exact: false })).toBeVisible();
  await expect
    .poll(() =>
      dialog.locator('.ant-modal-body').evaluate((body) => body.scrollWidth - body.clientWidth)
    )
    .toBeLessThanOrEqual(1);
  expect(sent).toBeUndefined();
  await skipUnverified.click();
  await expect.poll(() => sent).toBeDefined();
  expect(sent).toMatchObject({ text: editedText, stateUnknown: false });
  expect(sent!.changes).toEqual([
    {
      subject: '林舟',
      field: 'location',
      value: '旧居',
      evidence: '林舟回到旧居',
      timeline: 'present',
    },
    {
      subject: '钥匙',
      field: 'holder',
      value: '周衡',
      evidence: '钥匙在周衡手里',
      timeline: 'present',
    },
  ]);
  await expect(states.getByText('本段未提取到可核对的状态。')).toBeVisible();
  await expect(addState).toBeEnabled();
  await expect(confirm).toBeEnabled();
});
