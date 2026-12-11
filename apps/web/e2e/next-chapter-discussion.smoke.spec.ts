import { expect, test } from '@playwright/test';

const PROJECT_ID = 'discussion-layout-fixture';
const DISCUSSION_URL = `**/api/projects/${PROJECT_ID}/next-chapter-discussion`;
const CARDS = Array.from({ length: 10 }, (_, index) => ({
  id: `card-${index + 1}`,
  title: `测试人物 ${index + 1} 的背景和关系设定`,
}));
const ANSWER = [
  '可以让周鸣先在门外停一停。上一章他已经改了口，下一章开头可以用一个动作接住这个变化。',
  '他听见屋里有人把刚说过的话复述了一遍，才意识到自己改口并没有骗过所有人。于是他把准备递出去的信收了回来。',
  '这里可以留一个小悬念。读者知道他在保护某个人，暂时只看见他改了决定。等对方追出门，再决定这件事要不要揭开。',
].join('\n\n');

test('讨论大纲采纳后进入指定章节的工作台', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('token', 'adopt-fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'adopt-author', name: '作者' } } })
  );
  await page.route(`**/api/projects/${PROJECT_ID}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '采纳测试' },
          knowledge: { chapters: [], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.route(`${DISCUSSION_URL}/target`, (route) =>
    route.fulfill({ json: { code: 0, data: { targetChapterNo: 120 } } })
  );
  await page.route(`${DISCUSSION_URL}/persona-cards`, (route) =>
    route.fulfill({ json: { code: 0, data: { cards: [] } } })
  );
  await page.route(`${DISCUSSION_URL}/stream`, (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"content","data":"从城门写起。"}\n\ndata: {"event":"end","completed":true}\n\n',
    })
  );
  await page.route(`${DISCUSSION_URL}/outline`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: { outlineText: '周鸣在城门作出决定。', goal: '推进故事', evidenceRefs: [] },
      },
    })
  );
  await page.route(`${DISCUSSION_URL}/adopt`, (route) =>
    route.fulfill({ json: { code: 0, data: { outlineId: 'outline-120', evidenceRefs: [] } } })
  );
  await page.goto(`/projects/${PROJECT_ID}/workbench`);
  await page.getByTestId('discussion-open').click();
  await page.getByTestId('discussion-input').fill('下一章怎么写？');
  await page.getByTestId('discussion-send').click();
  await page.getByTestId('discussion-organize').click();
  await expect(page.getByTestId('discussion-outline-input')).toHaveValue('周鸣在城门作出决定。');
  await page.getByTestId('discussion-adopt').click();
  await expect(page.getByRole('dialog', { name: /讨论下一章/ })).toHaveCount(0);
  await expect(page.getByText('第 120 章大纲已进入工作台，请确认后再生成正文')).toBeVisible();
  await expect(page.locator('.outline-textarea')).toHaveValue('周鸣在城门作出决定。');
});

test.use({ viewport: { width: 1280, height: 720 } });

test('等待思考时显示状态，同批回复和结束帧也逐步呈现 Markdown', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'discussion-stream-fixture');
    const fetchFromServer = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith('/next-chapter-discussion/stream')) {
        return fetchFromServer(input, init);
      }
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              document.documentElement.dataset.discussionFixtureReady = 'true';
              window.addEventListener('fixture-discussion-sse', (event) => {
                const { frames, done } = (
                  event as CustomEvent<{ frames: unknown[]; done: boolean }>
                ).detail;
                const data = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('');
                controller.enqueue(new TextEncoder().encode(data));
                if (done) controller.close();
              });
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      );
    };
  });
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'stream-author', name: '测试作者' } } })
  );
  await page.route(`**/api/projects/${PROJECT_ID}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '讨论流式测试' },
          knowledge: { chapters: [], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.route(`${DISCUSSION_URL}/target`, (route) =>
    route.fulfill({ json: { code: 0, data: { targetChapterNo: 1 } } })
  );
  await page.route(`${DISCUSSION_URL}/persona-cards`, (route) =>
    route.fulfill({ json: { code: 0, data: { cards: [] } } })
  );
  const sendFrames = (frames: unknown[], done = false) =>
    page.evaluate(
      (detail) => window.dispatchEvent(new CustomEvent('fixture-discussion-sse', { detail })),
      { frames, done }
    );

  await page.goto(`/projects/${PROJECT_ID}/workbench`);
  await page.getByTestId('discussion-open').click();
  await page.getByTestId('discussion-input').fill('下一章从哪里写起？');
  await page.getByTestId('discussion-send').click();
  const progress = page.getByTestId('discussion-progress');
  await expect(progress).toContainText('正在准备回复');
  await expect(page.locator('html')).toHaveAttribute('data-discussion-fixture-ready', 'true');
  await sendFrames([{ event: 'stage', stage: 'thinking' }]);
  await expect(progress).toContainText('模型正在思考');

  await sendFrames(
    [
      { event: 'content', data: `**从城门写起。**\n\n${ANSWER}\n\n收束：天亮后再见。` },
      { event: 'end', completed: true },
    ],
    true
  );
  const reply = page.locator('.discussion-reply-markdown');
  await expect(reply.getByText('从城门写起。', { exact: true })).toBeVisible();
  await expect(reply).not.toContainText('收束：天亮后再见。', { timeout: 100 });
  await expect(reply).toContainText('收束：天亮后再见。');
  await expect(progress).toHaveCount(0);
});

for (const pickerOpen of [false, true]) {
  test(`讨论两轮并勾选多张卡后，${pickerOpen ? '展开' : '折叠'}选择器仍可输入发送`, async ({
    page,
  }) => {
    // 只验证真实工作台的浏览器布局。项目、账号和生成都使用响应替身。
    await page.addInitScript(() => localStorage.setItem('token', 'discussion-layout-fixture'));
    await page.route('**/api/**', (route) => route.abort());
    await page.route('**/api/auth/me', (route) =>
      route.fulfill({ json: { code: 0, data: { userId: 'layout-author', name: '测试作者' } } })
    );
    await page.route(`**/api/projects/${PROJECT_ID}/workspace`, (route) =>
      route.fulfill({
        json: {
          code: 0,
          data: {
            project: { name: '讨论布局测试' },
            knowledge: { chapters: [], outlineSummary: '' },
            settings: {},
            personas: [],
          },
        },
      })
    );
    await page.route(`${DISCUSSION_URL}/target`, (route) =>
      route.fulfill({ json: { code: 0, data: { targetChapterNo: 1 } } })
    );
    await page.route(`${DISCUSSION_URL}/persona-cards`, (route) =>
      route.fulfill({ json: { code: 0, data: { cards: CARDS } } })
    );
    await page.route(`${DISCUSSION_URL}/stream`, (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: [
          { event: 'content', data: ANSWER },
          { event: 'end', traceId: 'layout', chapterNo: 1, completed: true, personaCards: [] },
        ]
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join(''),
      })
    );

    await page.goto(`/projects/${PROJECT_ID}/workbench`);
    const output = page.getByRole('main', { name: '生成产出' });
    const originalWidth = (await output.boundingBox())?.width;
    const trigger = page.getByTestId('discussion-open');
    const knowledge = page.locator('.wb-knowledge-inline');
    await expect(knowledge).toBeVisible();
    const [triggerBox, knowledgeBox] = await Promise.all([
      trigger.boundingBox(),
      knowledge.boundingBox(),
    ]);
    expect(triggerBox?.y).toBeCloseTo(knowledgeBox!.y, 0);
    expect(triggerBox?.height).toBeCloseTo(knowledgeBox!.height, 0);
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: /讨论下一章/ });
    await expect(dialog).toBeVisible();
    expect((await dialog.boundingBox())?.width).toBeGreaterThan(850);
    expect((await output.boundingBox())?.width).toBeCloseTo(originalWidth ?? 0, 0);

    const panel = page.getByTestId('next-chapter-discussion-panel');
    const input = panel.getByTestId('discussion-input');
    const send = panel.getByTestId('discussion-send');
    const toggle = panel.getByTestId('discussion-persona-toggle');
    const composer = panel.locator('.next-discussion-composer');
    await expect(toggle).toBeEnabled();
    for (const [index, question] of ['周鸣来找谁？', '他为什么等在门外？'].entries()) {
      await input.fill(question);
      await input.press('Enter');
      await expect(panel.getByTestId('discussion-persona-report')).toHaveCount(index + 1);
      await expect(input).toBeEditable();
    }

    const initialComposerHeight = await composer.evaluate((element) => element.offsetHeight);
    await toggle.click();
    for (const card of CARDS.slice(0, 5)) {
      await panel.getByTestId(`discussion-persona-option-${card.id}`).check();
    }
    const selected = panel.getByTestId('discussion-persona-selected');
    await expect(selected.getByRole('button')).toHaveCount(5);
    expect(await selected.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true
    );
    expect(await composer.evaluate((element) => element.offsetHeight)).toBe(initialComposerHeight);
    if (!pickerOpen) {
      await toggle.click();
    }

    await expect(input).toBeInViewport({ ratio: 1, timeout: 2_000 });
    await expect(send).toBeInViewport({ ratio: 1, timeout: 2_000 });
    await input.fill('那他为什么不进门？');
    await send.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(panel.getByTestId('discussion-persona-report')).toHaveCount(3);
    await expect(
      panel.getByRole('article').last().getByText('等对方追出门', { exact: false })
    ).toBeInViewport();
  });
}

test('参考章节随会话恢复，清空讨论保留选材和已保存状态', async ({ page }) => {
  test.setTimeout(60_000);
  const priorChapters = [
    { chapterNo: 12, title: '旧仓库里藏着一封迟迟没有寄出的信', summary: '未收线：蓝铜钥匙的来历' },
    { chapterNo: 18, title: '钥匙', summary: '未收线：蓝铜钥匙的用途' },
    { chapterNo: 41, title: '暗门', summary: '未收线：蓝铜钥匙的下落' },
    {
      chapterNo: 118,
      title: '周鸣改口之后决定独自离开北门',
      summary: '周鸣临时改口。',
      summaryStale: true,
    },
    { chapterNo: 119, title: '前章的最后一幕发生在封锁的城门下', summary: '准备走进城门。' },
  ];
  const streamSelections: number[][] = [];
  const outlineSelections: number[][] = [];
  await page.addInitScript(() => localStorage.setItem('token', 'discussion-reference-fixture'));
  // Session restoration does not require remote fonts on any of its page loads.
  await page.route('https://fonts.googleapis.com/**', (route) =>
    route.fulfill({ contentType: 'text/css', body: '' })
  );
  await page.route('https://fonts.gstatic.com/**', (route) => route.abort());
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'reference-author', name: '测试作者' } } })
  );
  await page.route(`**/api/projects/${PROJECT_ID}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '参考章节测试' },
          knowledge: { chapters: priorChapters, outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.route(`${DISCUSSION_URL}/target`, (route) =>
    route.fulfill({ json: { code: 0, data: { targetChapterNo: 120 } } })
  );
  await page.route(`${DISCUSSION_URL}/persona-cards`, (route) =>
    route.fulfill({ json: { code: 0, data: { cards: [CARDS[0]] } } })
  );
  await page.route(`${DISCUSSION_URL}/stream`, (route) => {
    const { referenceChapterNos } = route.request().postDataJSON();
    streamSelections.push(referenceChapterNos);
    return route.fulfill({
      contentType: 'text/event-stream',
      body: [
        { event: 'content', data: '周鸣可能有自己的顾虑。' },
        {
          event: 'end',
          completed: true,
          referenceChapters: referenceChapterNos.map((chapterNo: number) => ({
            chapterNo,
            status: 'included',
            summaryStatus: 'included',
          })),
        },
      ]
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join(''),
    });
  });
  await page.route(`${DISCUSSION_URL}/outline`, (route) => {
    const { referenceChapterNos } = route.request().postDataJSON();
    outlineSelections.push(referenceChapterNos);
    return route.fulfill({
      json: {
        code: 0,
        data: {
          outlineText: '从周鸣的顾虑展开。',
          goal: '推进周鸣的故事',
          evidenceRefs: [],
          referenceChapters: [{ chapterNo: 118, status: 'partial', reason: 'budget' }],
        },
      },
    });
  });
  await page.route(`${DISCUSSION_URL}/adopt`, (route) =>
    route.fulfill({
      status: 409,
      json: { code: 1309, error: 'WORKBENCH_DRAFT_CONFLICT', message: '服务器已有草稿' },
    })
  );

  await page.goto(`/projects/${PROJECT_ID}/chapters`);
  const chapterTabs = page.getByRole('tablist', { name: '章节列表' }).getByRole('tab');
  await expect(chapterTabs).toHaveCount(5);
  await expect(chapterTabs.first()).toHaveAccessibleName(/第119章/);
  await expect(chapterTabs.first()).toHaveAttribute('aria-selected', 'true');
  await expect(chapterTabs.last()).toHaveAccessibleName(/第12章/);
  await page.goto(`/projects/${PROJECT_ID}/chapters?chapterNo=18`);
  await expect(chapterTabs.filter({ hasText: /第18章/ })).toHaveAttribute('aria-selected', 'true');
  await page.goto(`/projects/${PROJECT_ID}/workbench`);
  await page.getByTestId('discussion-open').click();
  const toggle = page.getByTestId('discussion-reference-toggle');
  await toggle.click();
  await page.getByLabel('搜索范围').selectOption('foreshadow');
  await page.getByTestId('discussion-reference-search').fill('蓝铜钥匙');
  for (const chapterNo of [12, 18, 41]) {
    await expect(page.getByTestId(`discussion-reference-option-${chapterNo}`)).toBeVisible();
  }
  await expect(page.getByRole('link', { name: '查看来源章节' })).toHaveCount(3);
  expect(streamSelections).toEqual([]);
  await page.getByTestId('discussion-reference-remove-119').click();
  await page.getByTestId('discussion-reference-option-18').check();
  await page.getByTestId('discussion-input').fill('看看这条伏笔');
  await page.getByTestId('discussion-send').click();
  await expect.poll(() => streamSelections.length).toBe(1);
  expect(streamSelections[0]).toEqual([18]);
  await expect(page.getByTestId('discussion-reference-report')).toContainText('第 18 章');
  await page.getByTestId('discussion-clear').click();
  await page
    .getByRole('dialog')
    .filter({ hasText: '清空本章讨论？' })
    .getByRole('button', { name: '清空讨论', exact: true })
    .click();
  await expect(page.getByTestId('discussion-reference-report')).toHaveCount(0);
  await page.getByTestId('discussion-reference-remove-18').click();
  await toggle.click();
  await page.getByLabel('搜索范围').selectOption('chapter');
  await page.getByTestId('discussion-reference-search').fill('');
  await page.getByTestId('discussion-reference-option-119').check();
  streamSelections.length = 0;
  await expect(page.getByTestId('discussion-reference-option-119')).toBeChecked();
  await expect(page.locator('#discussion-reference-picker').getByText('摘要待更新')).toBeVisible();
  await expect(
    page.locator('#discussion-reference-picker input[type="checkbox"]').first()
  ).toHaveAttribute('data-testid', 'discussion-reference-option-119');
  await page.getByRole('button', { name: '查看第 119 章摘要' }).click();
  await expect(page.getByText('准备走进城门。', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '查看第 12 章摘要' }).click();
  await expect(page.getByText('未收线：蓝铜钥匙的来历', { exact: true })).toBeVisible();
  await toggle.click();
  await page.getByTestId('discussion-reference-remove-119').click();
  await expect(page.getByTestId('discussion-reference-empty')).toBeVisible();
  await page.reload();
  await page.getByTestId('discussion-open').click();
  await expect(toggle).toBeEnabled();
  await expect(page.getByTestId('discussion-reference-empty')).toBeVisible();

  await page.getByTestId('discussion-input').fill('看看第 12 章。');
  await page.getByTestId('discussion-send').click();
  await expect(page.getByTestId('discussion-reference-report')).toContainText('未带入参考章节');
  expect(streamSelections).toEqual([[]]);

  const composer = page.locator('.next-discussion-composer');
  const initialComposerHeight = await composer.evaluate((element) => element.offsetHeight);
  await toggle.click();
  const search = page.getByTestId('discussion-reference-search');
  await search.fill('旧仓库');
  await page.getByTestId('discussion-reference-option-12').check();
  await search.fill('第 118 章');
  await page.getByTestId('discussion-reference-option-118').check();
  await search.fill('第 119 章');
  await page.getByTestId('discussion-reference-option-119').check();
  const selected = page.getByTestId('discussion-reference-selected');
  await expect(selected.getByRole('listitem')).toHaveCount(3);
  expect(await selected.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
    true
  );
  expect(await composer.evaluate((element) => element.offsetHeight)).toBe(initialComposerHeight);
  await toggle.click();
  await page.getByTestId('discussion-reference-remove-119').click();
  await page.getByTestId('discussion-reference-remove-12').click();
  await page.getByTestId('discussion-organize').click();
  await expect(page.getByTestId('discussion-outline-reference-report')).toContainText(
    '第 118 章（节选）'
  );
  expect(outlineSelections).toEqual([[118]]);
  await page.getByTestId('discussion-close').click();
  await page.getByTestId('discussion-open').click();
  await expect(page.getByTestId('discussion-reference-remove-118')).toBeVisible();
  await page.getByRole('button', { name: '大纲草案', exact: true }).click();
  await expect(page.getByTestId('discussion-outline-reference-report')).toContainText(
    '第 118 章（节选）'
  );
  await page.getByRole('button', { name: '讨论', exact: true }).click();
  await expect(page.getByTestId('discussion-input')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await toggle.click();
  const referencePopup = page.locator('#discussion-reference-picker');
  await expect(referencePopup).toBeInViewport({ ratio: 1 });
  expect((await referencePopup.boundingBox())?.width).toBeGreaterThan(300);
  await toggle.click();
  await page.getByRole('button', { name: '方向备注' }).click();
  const directionField = await page.getByTestId('discussion-direction').boundingBox();
  const messageField = await page.getByTestId('discussion-input').boundingBox();
  expect(
    directionField && messageField && messageField.y - directionField.y - directionField.height
  ).toBeGreaterThanOrEqual(10);
  await expect(page.getByTestId('discussion-input')).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId('discussion-send')).toBeInViewport({ ratio: 1 });
  await page.getByTestId('discussion-input').fill('下一章从他的决定写起。');
  await page.getByTestId('discussion-send').click();
  await expect(page.getByTestId('discussion-reference-report')).toHaveCount(2);
  await expect(page.getByTestId('discussion-reference-report').last()).toContainText('摘要已带入');
  expect(streamSelections).toEqual([[], [118]]);

  await page.getByRole('button', { name: '大纲草案', exact: true }).click();
  await page.getByTestId('discussion-adopt').click();
  const conflict = page.getByRole('dialog').filter({
    has: page.getByText('服务器已有工作台草稿', { exact: true }),
  });
  await expect(conflict).toBeVisible();
  await conflict.getByRole('button', { name: /取\s*消/ }).click();
  await expect(conflict).toHaveCount(0);
  const outline = page.getByTestId('discussion-outline-input');
  await expect(outline).toBeVisible();
  await expect(outline).toHaveValue('从周鸣的顾虑展开。');
  await expect(page.getByTestId('discussion-adopt')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /讨论下一章/ })).toHaveCount(0);
  await expect(page.getByTestId('discussion-open')).toBeFocused();

  await page.getByTestId('discussion-open').click();
  await page.getByTestId('discussion-persona-toggle').click();
  await page.getByTestId('discussion-persona-option-card-1').check();
  await page.getByTestId('discussion-persona-toggle').click();
  await page.getByRole('button', { name: '方向备注' }).click();
  await page.getByTestId('discussion-direction').fill('这条备注稍后清除');
  const input = page.getByTestId('discussion-input');
  await input.fill('这条输入还没发');

  const clear = page.getByTestId('discussion-clear');
  const confirmation = page.getByRole('dialog').filter({
    has: page.getByText('清空本章讨论？', { exact: true }),
  });
  await clear.click();
  await confirmation.getByRole('button', { name: /取\s*消/ }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(input).toHaveValue('这条输入还没发');
  await expect(page.getByRole('button', { name: '大纲草案', exact: true })).toBeVisible();
  await expect(page.getByTestId('discussion-reference-report')).toHaveCount(2);

  await clear.click();
  await confirmation.getByRole('button', { name: '清空讨论' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(clear).toBeDisabled();
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(page.getByTestId('discussion-reference-report')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '大纲草案', exact: true })).toHaveCount(0);

  await page.reload();
  await page.getByTestId('discussion-open').click();
  await expect(page.getByTestId('discussion-reference-remove-118')).toBeVisible();
  await expect(page.getByTestId('discussion-persona-remove-card-1')).toBeVisible();
  await expect(page.getByTestId('discussion-messages').getByRole('article')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '大纲草案', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '方向备注' }).click();
  await expect(page.getByTestId('discussion-direction')).toHaveValue('');
});
