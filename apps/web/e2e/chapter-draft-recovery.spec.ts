import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('章节历史可对照并确认恢复，冲突时保留当前正文', async ({ page }) => {
  const projectId = 'history-fixture';
  const base = `**/api/projects/${projectId}`;
  const hash = createHash('sha256').update('当前正文').digest('hex');
  const chapter = {
    chapterNo: 1,
    title: '当前标题',
    content: '当前正文',
    contentHash: hash,
    summary: '',
    updatedAt: '2026-01-02T00:00:00Z',
  };
  const version = {
    id: 'old',
    title: '旧标题',
    content: '昨日结尾原文',
    source: 'save',
    createdAt: '2026-01-01T00:00:00Z',
  };
  let attempts = 0;
  let sent: unknown;
  await page.addInitScript(() => localStorage.setItem('token', 'history-fixture'));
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
  await page.route(`${base}/knowledge/chapters/1/versions`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: [
          {
            id: version.id,
            title: version.title,
            source: version.source,
            createdAt: version.createdAt,
          },
        ],
      },
    })
  );
  await page.route(`${base}/knowledge/chapters/1/versions/old`, (route) =>
    route.fulfill({ json: { code: 0, data: version } })
  );
  await page.route(`${base}/knowledge/chapters/1/versions/old/restore`, (route) => {
    sent = route.request().postDataJSON();
    attempts++;
    if (attempts === 1)
      return route.fulfill({ status: 409, json: { code: 1307, message: '版本冲突' } });
    return route.fulfill({
      json: {
        code: 0,
        data: {
          ...chapter,
          title: version.title,
          content: version.content,
          contentHash: createHash('sha256').update(version.content).digest('hex'),
          contentChanged: true,
          pendingActions: [],
        },
      },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('tab').filter({ hasText: '当前标题' }).click();
  await page.getByRole('button', { name: '查看章节历史' }).click();
  const dialog = page.getByRole('dialog', { name: '第 1 章保存历史' });
  await dialog.getByLabel('选择历史版本').selectOption('old');
  await expect(dialog.getByLabel('历史正文（可选择并复制）')).toHaveValue('昨日结尾原文');
  await expect(dialog.getByLabel('对照正文')).toHaveValue('当前正文');
  await dialog.getByRole('button', { name: '恢复所选历史版本' }).click();
  await page.getByRole('button', { name: /^恢\s*复$/ }).click();
  await expect(dialog.getByRole('alert')).toContainText('恢复失败');
  await expect(dialog.getByLabel('对照正文')).toHaveValue('当前正文');
  expect(sent).toEqual({ expectedEditBasis: { title: '当前标题', contentHash: hash } });
  await dialog.getByRole('button', { name: '恢复所选历史版本' }).click();
  await page.getByRole('button', { name: /^恢\s*复$/ }).click();
  await expect(dialog.getByRole('status')).toHaveText('恢复成功。');
  await expect(dialog.getByLabel('对照正文')).toHaveValue('昨日结尾原文');
});

test('保存后处理等待期间可以继续保存另一章而不刷新工作区', async ({ page }) => {
  const projectId = 'after-save-pending';
  const base = `**/api/projects/${projectId}`;
  const chapters = [1, 2].map((chapterNo) => ({
    chapterNo,
    title: `第${chapterNo}章`,
    content: `正文${chapterNo}`,
    summary: '',
    isLocked: false,
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  let workspaceRequests = 0;
  let afterSaveStarted = false;
  let releaseAfterSave!: () => void;
  const pending = new Promise<void>((resolve) => {
    releaseAfterSave = resolve;
  });
  await page.addInitScript(() => localStorage.setItem('token', 'after-save-fixture'));
  page.on('dialog', (dialog) => void dialog.accept());
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route(`${base}/workspace`, (route) => {
    workspaceRequests++;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '测试' },
          knowledge: { chapters, outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    });
  });
  await page.route(`${base}/knowledge/chapters`, (route) => {
    const request = route.request().postDataJSON();
    const chapter = chapters.find((item) => item.chapterNo === request.chapterNo)!;
    chapter.content = request.content;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          ...chapter,
          contentHash: createHash('sha256').update(chapter.content).digest('hex'),
          contentChanged: true,
          pendingActions:
            request.chapterNo === 1
              ? [{ type: 'persona', label: '更新人物', estimatedTokens: 1 }]
              : [],
        },
      },
    });
  });
  await page.route(`${base}/knowledge/chapters/1/after-save`, async (route) => {
    afterSaveStarted = true;
    await pending;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"done","completed":true}\n\n',
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('tab').filter({ hasText: '第1章' }).click();
  const baseline = workspaceRequests;
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('textarea.field-textarea').last().fill('第一章新正文');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => afterSaveStarted).toBe(true);
  await expect(page.locator('pre.content-text')).toHaveText('第一章新正文');
  expect(workspaceRequests).toBe(baseline);
  await page.getByRole('tab').filter({ hasText: '第2章' }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('textarea.field-textarea').last().fill('第二章新正文');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => chapters[1].content).toBe('第二章新正文');
  expect(workspaceRequests).toBe(baseline);
  releaseAfterSave();
});

for (const scenario of ['拒绝', '失败'] as const) {
  test(`保存正文后${scenario}可选后处理时保留正文且不重新读取知识库`, async ({ page }) => {
    const projectId = `after-save-${scenario === '拒绝' ? 'declined' : 'failed'}`;
    const base = `**/api/projects/${projectId}`;
    const chapter = {
      chapterNo: 1,
      title: '第1章',
      content: '原正文',
      summary: '',
      isLocked: false,
      updatedAt: '2026-01-01T00:00:00Z',
    };
    let fullReads = 0;
    let afterSaveCalls = 0;
    let confirmed = false;
    await page.addInitScript(() => localStorage.setItem('token', 'after-save-fixture'));
    page.on('dialog', (dialog) => {
      confirmed = true;
      void (scenario === '拒绝' ? dialog.dismiss() : dialog.accept());
    });
    await page.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if (
        route.request().method() === 'GET' &&
        url.pathname.startsWith(`/api/projects/${projectId}/`)
      )
        fullReads++;
      return route.abort();
    });
    await page.route('**/api/auth/me', (route) =>
      route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
    );
    await page.route(`${base}/workspace`, (route) => {
      fullReads++;
      return route.fulfill({
        json: {
          code: 0,
          data: {
            project: { name: '测试' },
            knowledge: { chapters: [chapter], outlineSummary: '' },
            settings: {},
            personas: [],
          },
        },
      });
    });
    await page.route(`${base}/knowledge/chapters`, (route) => {
      chapter.content = route.request().postDataJSON().content;
      return route.fulfill({
        json: {
          code: 0,
          data: {
            ...chapter,
            contentHash: createHash('sha256').update(chapter.content).digest('hex'),
            contentChanged: true,
            pendingActions: [{ type: 'persona', label: '更新人物', estimatedTokens: 1 }],
          },
        },
      });
    });
    await page.route(`${base}/knowledge/chapters/1/after-save`, (route) => {
      afterSaveCalls++;
      return route.fulfill({ status: 500, json: { code: 1500, message: '后处理失败' } });
    });
    await page.goto(`/projects/${projectId}/chapters`);
    await page.getByRole('tab').filter({ hasText: '第1章' }).click();
    const baseline = fullReads;
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await page.locator('textarea.field-textarea').last().fill('已经保存的新正文');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect.poll(() => confirmed).toBe(true);
    await expect(page.locator('pre.content-text')).toHaveText('已经保存的新正文');
    if (scenario === '拒绝') {
      await expect(page.getByText('第1章已保存（未执行后处理）').first()).toBeVisible();
      expect(afterSaveCalls).toBe(0);
    } else {
      await expect.poll(() => afterSaveCalls).toBe(1);
      await expect(page.getByText(/后处理失败/).first()).toBeVisible();
    }
    expect(chapter.content).toBe('已经保存的新正文');
    expect(fullReads).toBe(baseline);
  });
}

test('章节草稿刷新后可恢复，保存失败后保留，再带原始版本保存', async ({ page }) => {
  const projectId = 'chapter-draft-fixture';
  const base = `**/api/projects/${projectId}`;
  const original = {
    chapterNo: 1,
    title: '原始标题',
    content: '原始正文',
    summary: '',
    isLocked: false,
    updatedAt: '2026-01-01T00:00:00Z',
  };
  let chapter = { ...original };
  const requests: Array<Record<string, unknown>> = [];
  await page.addInitScript(() => localStorage.setItem('token', 'chapter-draft-fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'draft-author', name: '作者' } } })
  );
  await page.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '草稿测试' },
          knowledge: { chapters: [chapter], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.route(`${base}/knowledge/chapters`, (route) => {
    requests.push(route.request().postDataJSON());
    if (requests.length === 1)
      return route.fulfill({ status: 409, json: { code: 1307, message: '版本冲突' } });
    chapter = {
      ...chapter,
      title: String(requests[1].title),
      content: String(requests[1].content),
    };
    return route.fulfill({
      json: { code: 0, data: { contentChanged: false, pendingActions: [] } },
    });
  });
  await page.goto(`/projects/${projectId}/chapters`);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#chapter-title-input').fill('修改后的标题');
  await page.locator('textarea.field-textarea').last().fill('修改后的正文');
  await expect(page.getByText('已暂存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '恢复草稿' }).first().click();
  await expect(page.locator('#chapter-title-input')).toHaveValue('修改后的标题');
  await expect(page.locator('textarea.field-textarea').last()).toHaveValue('修改后的正文');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator('textarea.field-textarea').last()).toHaveValue('修改后的正文');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({
    chapterNo: 1,
    title: '修改后的标题',
    content: '修改后的正文',
    expectedEditBasis: { title: '原始标题', contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
});

test('同一章节的两个标签页保留各自的草稿，旧标签保存遇到可核对的版本冲突', async ({
  context,
  page,
}) => {
  const url = '/projects/two-drafts/chapters';
  const base = '**/api/projects/two-drafts';
  let chapter = {
    chapterNo: 1,
    title: '原标题',
    content: '最早的正文',
    summary: '',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  await context.addInitScript(() => localStorage.setItem('token', 'two-drafts-fixture'));
  await context.route('**/api/**', (route) => route.abort());
  await context.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'shared-author', name: '作者' } } })
  );
  await context.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '并发草稿' },
          knowledge: { chapters: [chapter], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await context.route(`${base}/knowledge/chapters`, (route) => {
    const request = route.request().postDataJSON();
    const currentHash = createHash('sha256').update(chapter.content).digest('hex');
    if (
      request.expectedEditBasis?.title !== chapter.title ||
      request.expectedEditBasis?.contentHash !== currentHash
    ) {
      return route.fulfill({ status: 409, json: { code: 1307, message: '版本冲突' } });
    }
    chapter = { ...chapter, title: request.title, content: request.content };
    return route.fulfill({ json: { code: 0, data: { ...chapter, pendingActions: [] } } });
  });
  const second = await context.newPage();
  for (const tab of [page, second]) {
    await tab.goto(url);
    await tab.getByRole('button', { name: '编辑', exact: true }).click();
  }
  const editor = (tab: typeof page) => tab.locator('textarea.field-textarea').last();
  await editor(page).fill('甲标签的改稿');
  await editor(second).fill('乙标签的改稿');
  for (const tab of [page, second])
    await expect(tab.getByText('已暂存', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => chapter.content).toBe('甲标签的改稿');
  await second.getByRole('button', { name: '保存', exact: true }).click();
  await expect(second.getByText('查看服务器已保存版本', { exact: true })).toBeVisible();
  await expect(editor(second)).toHaveValue('乙标签的改稿');
  await second.reload();
  await second.getByText('已保存章节有变化，查看两份正文').click();
  await expect(second.getByText('甲标签的改稿', { exact: true }).first()).toBeVisible();
  await expect(second.getByText('乙标签的改稿', { exact: true })).toBeVisible();
  await second.getByRole('button', { name: '以当前版本为基准恢复草稿' }).click();
  await expect(editor(second)).toHaveValue('乙标签的改稿');
  expect(chapter.content).toBe('甲标签的改稿');
});
