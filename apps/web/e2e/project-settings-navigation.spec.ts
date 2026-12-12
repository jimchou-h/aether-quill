import { expect, test, type Page } from '@playwright/test';

type SettingsRequest = { project: string; path: string; method: string; body: unknown };

const templateKey = 'chapter.optimize.plan';

async function mockSettings(page: Page, respond?: (request: SettingsRequest) => Promise<unknown>) {
  const writes: SettingsRequest[] = [];
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ body: '' }));
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.fulfill({ json: { code: 0, data: {} } }));
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } })
  );
  await page.route('**/api/projects/*/**', async (route) => {
    const parts = new URL(route.request().url()).pathname.split('/');
    const request: SettingsRequest = {
      project: parts[3]!,
      path: parts.slice(4).join('/'),
      method: route.request().method(),
      body: route.request().postDataJSON(),
    };
    if (request.method !== 'GET') writes.push(request);
    const data = (await respond?.(request)) ?? settingsResponse(request);
    await route.fulfill({ json: { code: 0, data } });
  });
  return writes;
}

function settingsResponse({ project, path, method, body }: SettingsRequest) {
  const settings = {
    chapterSummaryPromptCount: project === 'a' ? 5 : 7,
    chapterSummaryMemoryCount: 6,
    priorChapterTailChars: 900,
    outlineMaxChars: 5700,
    updatePersonaOnSave: true,
    generateRelationEventsOnSave: false,
    contentSafetyScanEnabled: true,
    contentSafetyCustomRules: [],
    chapterReviewRules: [],
  };
  switch (path) {
    case 'workspace':
      return { project: { id: project, name: project }, knowledge: { chapters: [] }, settings };
    case 'knowledge':
      return { outlineSummary: project + ' 的大纲' };
    case 'settings':
      return method === 'PUT' ? { ...settings, ...(body as object) } : settings;
    case 'prompt-config':
      return {
        systemPromptText: project + ' 的系统提示词',
        templates: [
          {
            id: project + '-system',
            category: 'system',
            content: project + ' 的系统提示词',
            version: 2,
            isPublished: true,
          },
        ],
      };
    case 'prompt-templates/' + project + '-system/versions':
      return [
        { version: 1, content: project + ' 的旧系统提示词', isPublished: true },
        { version: 2, content: project + ' 的系统提示词', isPublished: true },
      ];
    case 'task-prompts':
      return [
        {
          templateKey,
          name: '章节优化方案',
          defaultText: '仓库方案',
          draftText: project + ' 的任务提示词',
          publishedText: project + ' 的任务提示词',
          version: 2,
          hasCustomPublished: true,
        },
      ];
    case 'writing-style-guide':
      return { version: 1, entries: [] };
    case 'writing-style-samples':
      return [];
    default:
      return {};
  }
}

function settingsControls(page: Page) {
  return {
    advanced: page.getByRole('button', { name: /高级设置.*上下文预算、提示词与版本/ }),
    budget: page.getByLabel('大纲注入预算（字）'),
    system: page.getByPlaceholder('设置该项目的全局写作约束和风格指导'),
    task: page.getByPlaceholder('编辑 章节优化方案 的 system 角色指令'),
  };
}

test('同一项目收起高级设置后保留预算和提示词草稿且不发送写入', async ({ page }) => {
  const writes = await mockSettings(page);
  await page.goto('/projects/a/settings');
  const { advanced, budget, system, task } = settingsControls(page);
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByLabel('手动保存章节后，提示更新人物出场状态')).toBeVisible();
  await expect(budget).toBeHidden();
  await advanced.click();
  await expect(budget).toHaveValue('5700');
  await expect(system).toHaveValue('a 的系统提示词');
  await expect(task).toHaveValue('a 的任务提示词');

  await budget.fill('6300');
  await system.fill('作者尚未保存的系统草稿');
  await task.fill('作者尚未保存的任务草稿');
  await advanced.click();
  await expect(budget).toBeHidden();
  await advanced.click();

  await expect(budget).toHaveValue('6300');
  await expect(system).toHaveValue('作者尚未保存的系统草稿');
  await expect(task).toHaveValue('作者尚未保存的任务草稿');
  expect(writes).toEqual([]);
});

function deferred() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

async function switchSettingsProject(page: Page, project: string) {
  await page.evaluate((id) => {
    history.pushState({}, '', '/projects/' + id + '/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, project);
  await expect(page).toHaveURL(new RegExp('/projects/' + project + '/settings$'));
}

test('切换项目后迟到的系统提示词版本不能污染当前设置，返回时重新加载', async ({ page }) => {
  const aHistory = deferred();
  const writes = await mockSettings(page, async (request) => {
    if (request.project === 'a' && request.path === 'prompt-templates/a-system/versions') {
      await aHistory.pending;
    }
  });
  const firstHistory = page.waitForRequest('**/api/projects/a/prompt-templates/a-system/versions');
  try {
    await page.goto('/projects/a/settings');
    await firstHistory;
    await switchSettingsProject(page, 'b');
    const { advanced, system, task } = settingsControls(page);
    await advanced.click();
    await expect(system).toHaveValue('b 的系统提示词');
    await expect(task).toHaveValue('b 的任务提示词');
    const lateResponse = page.waitForResponse(
      '**/api/projects/a/prompt-templates/a-system/versions'
    );
    aHistory.release();
    await (await lateResponse).finished();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await expect(system).toHaveValue('b 的系统提示词');
    await expect(page.getByText('b 的旧系统提示词', { exact: true })).toBeVisible();

    await system.fill('b 尚未保存的系统提示词');
    const aReload = page.waitForRequest('**/api/projects/a/prompt-config');
    await switchSettingsProject(page, 'a');
    await aReload;
    await advanced.click();
    await expect(system).toHaveValue('a 的系统提示词');
    expect(writes).toEqual([]);
  } finally {
    aHistory.release();
  }
});

test('迟到的任务草稿保存只归属发起项目，当前项目仍可发布和回滚提示词', async ({ page }) => {
  const aSave = deferred();
  const taskPath = 'task-prompts/' + templateKey;
  const taskItem = (text: string, publishedText = text, version = 2) => ({
    templateKey,
    name: '章节优化方案',
    defaultText: '仓库方案',
    draftText: text,
    publishedText,
    version,
    hasCustomPublished: true,
  });
  let aTask = taskItem('a 的任务提示词');
  let bTask = taskItem('b 的任务提示词');
  let bSystemText = 'b 的系统提示词';
  let bSystemVersion = 2;
  let bSystemPublished = true;
  const originalBPreferences = {
    chapterSummaryPromptCount: 7,
    chapterSummaryMemoryCount: 6,
    priorChapterTailChars: 950,
    contextExcerptMaxChars: 600,
    outlineMaxChars: 6300,
    personaProfileMaxChars: 2900,
    relationMemoMaxChars: 3200,
    updatePersonaOnSave: true,
    generateRelationEventsOnSave: false,
    contentSafetyScanEnabled: false,
    chapterOptimizeSegmentCharSize: 4100,
    contentSafetyCustomRules: [
      { id: 'b-only-rule', pattern: '乙项目自定词', severity: 'medium', enabled: false },
    ],
  };
  let storedBPreferences = originalBPreferences;
  const writes = await mockSettings(page, async ({ project, path, method, body }) => {
    if (project === 'a' && path === 'task-prompts') return [aTask];
    if (project === 'a' && path === taskPath && method === 'PUT') {
      await aSave.pending;
      aTask = taskItem((body as { draftText: string }).draftText);
      return aTask;
    }
    if (project !== 'b') return;
    if (path === 'settings') {
      if (method === 'PUT') {
        storedBPreferences = {
          ...storedBPreferences,
          ...(body as Partial<typeof storedBPreferences>),
        };
      }
      return { ...storedBPreferences, chapterReviewRules: [] };
    }
    if (path === 'task-prompts') return [bTask];
    if (path === taskPath) {
      if (method === 'PUT') {
        bTask = { ...bTask, draftText: (body as { draftText: string }).draftText };
      }
      return bTask;
    }
    if (path === taskPath + '/publish') {
      bTask = taskItem(bTask.draftText, bTask.draftText, 3);
      return { version: 3 };
    }
    if (path === taskPath + '/rollback') {
      bTask = taskItem('b 的任务提示词');
      return { version: 2 };
    }
    if (path === 'prompt-config/publish') {
      bSystemText = (body as { systemPromptText: string }).systemPromptText;
      bSystemVersion = 3;
      bSystemPublished = true;
      return { version: bSystemVersion };
    }
    if (path === 'prompt-config/rollback') {
      bSystemText = 'b 的旧系统提示词';
      bSystemVersion = (body as { version: number }).version;
      bSystemPublished = true;
      return { version: bSystemVersion };
    }
    if (path === 'prompt-config') {
      if (method === 'PUT') {
        bSystemText = (body as { systemPromptText: string }).systemPromptText;
        bSystemVersion = 3;
        bSystemPublished = false;
        return { templateId: 'b-system', version: bSystemVersion, isPublished: bSystemPublished };
      }
      return {
        templates: [
          {
            id: 'b-system',
            category: 'system',
            content: bSystemText,
            version: bSystemVersion,
            isPublished: bSystemPublished,
          },
        ],
      };
    }
    if (path === 'prompt-templates/b-system/versions') {
      return [
        { version: 1, content: 'b 的旧系统提示词', isPublished: true },
        ...(bSystemVersion >= 2
          ? [{ version: 2, content: 'b 的系统提示词', isPublished: true }]
          : []),
        ...(bSystemVersion === 3
          ? [{ version: 3, content: bSystemText, isPublished: bSystemPublished }]
          : []),
      ];
    }
  });
  try {
    await page.goto('/projects/a/settings');
    const { advanced, budget, system, task } = settingsControls(page);
    const plan = page.getByRole('article').filter({
      has: page.getByRole('heading', { name: '章节优化方案', exact: true }),
    });
    await advanced.click();
    await budget.fill('6800');
    await system.fill('a 未保存的系统提示词');
    await task.fill('a 待保存的任务提示词');
    const held = page.waitForRequest(
      (request) => request.method() === 'PUT' && request.url().endsWith('/a/' + taskPath)
    );
    await plan.getByRole('button', { name: '保存草稿', exact: true }).click();
    await held;
    await task.fill('a 未保存的任务提示词');
    await expect(task).toHaveValue('a 未保存的任务提示词');
    await expect(budget).toHaveValue('6800');
    await expect(system).toHaveValue('a 未保存的系统提示词');
    await page.getByRole('button', { name: /AI 验收规则/ }).click();
    await page.getByRole('button', { name: '新增规则', exact: true }).click();
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('切换项目会丢弃这些修改');
      await dialog.accept();
    });
    await switchSettingsProject(page, 'b');
    await advanced.click();
    await expect(task).toHaveValue('b 的任务提示词');

    const late = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && response.url().endsWith('/a/' + taskPath)
    );
    aSave.release();
    await (await late).finished();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await expect(task).toHaveValue('b 的任务提示词');
    await expect(budget).toHaveValue('6300');
    await expect(system).toHaveValue('b 的系统提示词');

    const updatePersona = page.getByLabel('手动保存章节后，提示更新人物出场状态');
    await updatePersona.uncheck();
    await page.getByRole('button', { name: '保存生成偏好', exact: true }).click();
    await expect(page.getByRole('paragraph').filter({ hasText: /生成偏好已保存/ })).toBeVisible();

    await task.fill('b 要发布的任务提示词');
    await plan.getByRole('button', { name: '发布', exact: true }).click();
    await expect(plan.getByText('v3', { exact: true })).toBeVisible();
    await plan.getByRole('button', { name: '回滚上一版' }).click();
    await page.getByRole('button', { name: '确认回滚', exact: true }).click();
    await expect(task).toHaveValue('b 的任务提示词');

    const systemPanel = page
      .locator('section.panel')
      .filter({
        has: page.getByRole('heading', { name: /系统提示词/ }),
      })
      .last();
    await system.fill('b 要发布的系统提示词');
    await systemPanel.getByRole('button', { name: '保存草稿', exact: true }).click();
    await expect(systemPanel.getByText('草稿', { exact: true })).toBeVisible();
    await expect(systemPanel.getByText('v3', { exact: true })).toBeVisible();
    const draftVersion = page.locator('.version-entry').filter({
      has: page.getByText('b 要发布的系统提示词', { exact: true }),
    });
    await expect(draftVersion.getByText('v3', { exact: true })).toBeVisible();
    await expect(draftVersion.getByText('已发布', { exact: true })).toHaveCount(0);
    expect(writes.filter(({ path }) => path.startsWith('prompt-config'))).toEqual([
      {
        project: 'b',
        path: 'prompt-config',
        method: 'PUT',
        body: { systemPromptText: 'b 要发布的系统提示词' },
      },
    ]);

    await systemPanel.getByRole('button', { name: '发布', exact: true }).click();
    await expect(systemPanel.getByText('已发布', { exact: true })).toBeVisible();
    await expect(systemPanel.getByRole('button', { name: '发布', exact: true })).toBeDisabled();
    await expect(systemPanel.getByText('v3', { exact: true })).toBeVisible();
    await page
      .locator('.version-entry')
      .filter({ has: page.getByText('b 的旧系统提示词', { exact: true }) })
      .getByRole('button', { name: '回滚到此版本', exact: true })
      .click();
    await page.getByRole('button', { name: '确认回滚', exact: true }).click();
    await expect(system).toHaveValue('b 的旧系统提示词');

    await switchSettingsProject(page, 'a');
    await advanced.click();
    await expect(budget).toHaveValue('5700');
    await expect(system).toHaveValue('a 的系统提示词');
    await expect(task).toHaveValue('a 待保存的任务提示词');

    const reloadB = page.waitForRequest(
      (request) => request.method() === 'GET' && request.url().endsWith('/b/settings')
    );
    await switchSettingsProject(page, 'b');
    await reloadB;
    await advanced.click();
    for (const [label, value] of [
      ['Prompt 携带章节摘要数', 7],
      ['语义记忆章节数', 6],
      ['前章衔接字数', 950],
      ['大纲注入预算（字）', 6300],
      ['人物静态卡预算（字）', 2900],
      ['关系备忘预算（字）', 3200],
      ['无摘要摘录字数', 600],
      ['章节优化分段字数', 4100],
    ] as const) {
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(String(value));
    }
    await expect(updatePersona).not.toBeChecked();
    await expect(page.getByLabel('手动保存章节后，提示生成本章关系事件')).not.toBeChecked();
    await expect(page.getByLabel('AI 正文生成后执行内容安全扫描')).not.toBeChecked();
    await expect(page.getByPlaceholder('禁用词或短语')).toHaveValue('乙项目自定词');
    await expect(system).toHaveValue('b 的旧系统提示词');
    await expect(task).toHaveValue('b 的任务提示词');

    expect(writes).toEqual([
      { project: 'a', path: taskPath, method: 'PUT', body: { draftText: 'a 待保存的任务提示词' } },
      {
        project: 'b',
        path: 'settings',
        method: 'PUT',
        body: { ...originalBPreferences, updatePersonaOnSave: false },
      },
      { project: 'b', path: taskPath, method: 'PUT', body: { draftText: 'b 要发布的任务提示词' } },
      expect.objectContaining({ project: 'b', path: taskPath + '/publish', method: 'POST' }),
      expect.objectContaining({ project: 'b', path: taskPath + '/rollback', method: 'POST' }),
      {
        project: 'b',
        path: 'prompt-config',
        method: 'PUT',
        body: { systemPromptText: 'b 要发布的系统提示词' },
      },
      {
        project: 'b',
        path: 'prompt-config/publish',
        method: 'POST',
        body: { systemPromptText: 'b 要发布的系统提示词' },
      },
      { project: 'b', path: 'prompt-config/rollback', method: 'POST', body: { version: 1 } },
    ]);
  } finally {
    aSave.release();
  }
});

test('文风指南迟到的规则回执不跳转到其他项目，回到原项目可定位规则', async ({ page }) => {
  const ruleWrite = deferred();
  const guideline = '保留人物在重要对白前的停顿';
  const ruleText = '关键对白前写出人物的停顿';
  let attachedRule: object | undefined;
  const writes = await mockSettings(page, async (request) => {
    const { project, path, method, body } = request;
    if (project !== 'a') return;
    if (path === 'writing-style-guide') {
      return {
        version: 1,
        entries: [{ id: 'a-guide', text: guideline, scope: 'global', source: 'manual' }],
      };
    }
    if (path === 'settings' && method === 'PUT') {
      attachedRule = (body as { chapterReviewRulesAppend: object }).chapterReviewRulesAppend;
      await ruleWrite.pending;
    }
    if (path === 'settings' && attachedRule) {
      return { ...settingsResponse(request), chapterReviewRules: [attachedRule] };
    }
  });
  try {
    await page.goto('/projects/a/settings');
    const guide = page.getByRole('button', { name: /项目文风指南/ });
    const addRule = page.getByRole('button', { name: '加入验收规则', exact: true });
    const reviewRules = page.getByRole('button', { name: /AI 验收规则/ });
    await guide.click();
    await expect(page.getByText(guideline, { exact: true })).toBeVisible();
    await addRule.click();
    await page.getByLabel('规则正文', { exact: true }).fill(ruleText);
    const received = page.waitForRequest(
      (request) => request.method() === 'PUT' && request.url().endsWith('/a/settings')
    );
    await page.getByRole('button', { name: '保存验收规则', exact: true }).click();
    await received;

    await switchSettingsProject(page, 'b');
    await expect(reviewRules).toHaveAttribute('aria-expanded', 'false');
    const late = page.waitForResponse(
      (response) => response.request().method() === 'PUT' && response.url().endsWith('/a/settings')
    );
    ruleWrite.release();
    await (await late).finished();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await expect(reviewRules).toHaveAttribute('aria-expanded', 'false');

    await switchSettingsProject(page, 'a');
    await guide.click();
    await addRule.click();
    await expect(reviewRules).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByLabel('规则正文', { exact: true })).toHaveValue(ruleText);
    expect(writes).toEqual([
      expect.objectContaining({
        project: 'a',
        path: 'settings',
        method: 'PUT',
        body: { chapterReviewRulesAppend: expect.objectContaining({ text: ruleText }) },
      }),
    ]);
  } finally {
    ruleWrite.release();
  }
});

test('现行禁用词设置可读取、批量校验、修改和删除，保存后可重新读回', async ({ page }) => {
  let stored = {
    contentSafetyScanEnabled: true,
    contentSafetyCustomRules: [
      { id: 'keep-word', pattern: '旧塔代号', severity: 'high', enabled: false },
      { id: 'remove-word', pattern: '废弃暗语', severity: 'medium', enabled: true },
    ],
  };
  const writes = await mockSettings(page, async (request) => {
    if (request.project !== 'a' || request.path !== 'settings') return;
    if (request.method === 'PUT') {
      const changes = request.body as typeof stored;
      stored = {
        contentSafetyScanEnabled: changes.contentSafetyScanEnabled,
        contentSafetyCustomRules: changes.contentSafetyCustomRules,
      };
    }
    return { ...settingsResponse(request), ...stored };
  });

  await page.goto('/projects/a/settings');
  const scan = page.getByLabel('AI 正文生成后执行内容安全扫描');
  const ruleEditor = page.locator('.content-safety-rules-block');
  const patterns = ruleEditor.getByPlaceholder('禁用词或短语');
  await expect(patterns).toHaveCount(2);
  await expect(patterns.nth(0)).toHaveValue('旧塔代号');
  await expect(patterns.nth(1)).toHaveValue('废弃暗语');
  await expect(scan).toBeChecked();
  await scan.uncheck();

  await ruleEditor
    .getByLabel('批量添加（逗号分隔）')
    .fill('旧塔代号, 邻镇代号，高塔试读词, 邻镇代号, ' + '长'.repeat(65));
  await ruleEditor.getByRole('button', { name: '批量引入', exact: true }).click();
  await expect(ruleEditor.getByText(/已添加 2 条，跳过 3 个/)).toBeVisible();
  await expect(patterns).toHaveCount(4);
  await patterns.nth(0).fill('南塔代号');
  await ruleEditor.getByRole('button', { name: '删除', exact: true }).nth(1).click();
  await expect(patterns).toHaveCount(3);
  expect(writes).toEqual([]);

  await page.getByRole('button', { name: '保存生成偏好', exact: true }).click();
  await expect(
    page.getByText('生成偏好已保存（含 3 条禁用词）', { exact: true }).first()
  ).toBeVisible();
  expect(writes).toEqual([
    {
      project: 'a',
      path: 'settings',
      method: 'PUT',
      body: expect.objectContaining({
        contentSafetyScanEnabled: false,
        contentSafetyCustomRules: [
          { id: 'keep-word', pattern: '南塔代号', severity: 'high', enabled: false },
          { id: expect.stringMatching(/\S/), pattern: '邻镇代号', severity: 'low', enabled: true },
          {
            id: expect.stringMatching(/\S/),
            pattern: '高塔试读词',
            severity: 'low',
            enabled: true,
          },
        ],
      }),
    },
  ]);

  const readback = page.waitForResponse(
    (response) => response.request().method() === 'GET' && response.url().endsWith('/a/settings')
  );
  await page.reload();
  await readback;
  await expect(patterns).toHaveCount(3);
  await expect(patterns.nth(0)).toHaveValue('南塔代号');
  await expect(patterns.nth(1)).toHaveValue('邻镇代号');
  await expect(patterns.nth(2)).toHaveValue('高塔试读词');
  await expect(scan).not.toBeChecked();
  expect(writes).toHaveLength(1);
});
