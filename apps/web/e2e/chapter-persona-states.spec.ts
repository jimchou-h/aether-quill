import { expect, test, type Page } from '@playwright/test';

test('摘要旁读取并更新指定章的人物状态，切章及失败不丢摘要草稿', async ({ page }) => {
  const base = '**/api/projects/persona-fixture';
  const chapters = [1, 2, 3].map((chapterNo) => ({
    chapterNo,
    title: `章节${chapterNo} 林月`,
    content: chapterNo === 3 ? '' : `正文${chapterNo}`,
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
  const initialState = `受伤\n位置：${'NorthGate'.repeat(20)}`;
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
      chapterStates: [state(1, 'hash1', initialState)],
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
  const stateRow = panel.getByRole('listitem').filter({ hasText: '沈砚' });
  await expect(stateRow.getByText('本章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('受伤')).toBeVisible();
  await expect(panel).not.toContainText('林月');

  const desktopViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(panel.getByRole('button', { name: '更新本章人物状态' })).toBeVisible();
  await expect
    .poll(() => stateRow.evaluate((row) => row.scrollWidth <= row.clientWidth))
    .toBe(true);
  await page.setViewportSize(desktopViewport);

  await page.getByTestId('summary-edit').click();
  await page.getByTestId('summary-plot').fill('尚未保存');
  await panel.getByRole('button', { name: '更新本章人物状态' }).press('Enter');
  await expect.poll(() => sent).toEqual({ actions: ['persona'], expectedContentHash: 'hash1' });
  await expect(page.getByTestId('summary-plot')).toHaveValue('尚未保存');
  await expect(panel.getByRole('button', { name: '更新中…' })).toBeDisabled();
  await page.getByRole('tab').filter({ hasText: '章节2' }).click();
  await expect(stateRow.getByText('沿用第1章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('受伤')).toBeVisible();
  await expect(panel.getByRole('button', { name: '更新本章人物状态' })).toBeDisabled();
  release();
  await expect(stateRow.getByText('沿用第1章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('痊愈', { exact: true })).toBeVisible();
  await page.getByRole('tab').filter({ hasText: '章节1' }).click();
  await expect(stateRow.getByText('本章状态', { exact: true })).toBeVisible();
  await expect(stateRow.getByText('痊愈', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 320, height: 680 });
  await page.getByRole('tab').filter({ hasText: '章节3' }).click();
  await expect(panel.getByRole('button', { name: '更新本章人物状态' })).toBeDisabled();
  await expect(panel.getByText('保存正文后可更新人物状态。')).toBeVisible();
  await expect
    .poll(() => panel.evaluate((element) => element.scrollWidth <= element.clientWidth))
    .toBe(true);
  await page.setViewportSize(desktopViewport);

  await page.goto('/projects/persona-fixture/personas');
  await page.getByLabel('人物状态查看').selectOption('2');
  await expect(page.getByText('沿用第1章快照（截至第2章）')).toBeVisible();
  await expect(page.getByText('痊愈')).toBeVisible();
});

async function mockPersonaCards(
  page: Page,
  options: { firstReadFails?: boolean; firstUpdateFails?: boolean } = {}
) {
  const projectId = 'persona-cards-fixture';
  const base = `**/api/projects/${projectId}`;
  const people = [
    { id: 'a', name: '沈砚', profile: '北城线', state: '左腕受伤', status: 'published' },
    { id: 'b', name: '沈砚', profile: '南城线', state: '深夜巡查', status: 'draft' },
    { id: 'c', name: '林月', profile: '新登场', state: '随队出发', status: 'draft' },
  ];
  const docs = [
    { id: 'a-old', personaId: 'a', title: '北城旧卡', content: '留作旧资料' },
    { id: 'a-displayed', personaId: 'a', title: '北城当前卡', content: '北城设定正文' },
    { id: 'b-card', personaId: 'b', title: '南城当前卡', content: '南城设定正文' },
    { id: 'orphan', personaId: null, title: '旧孤儿卡', content: '未关联的历史资料' },
  ].map((doc) => ({
    ...doc,
    projectId,
    docType: 'persona_card',
    version: 1,
    indexStatus: 'completed',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }));
  const writes: Array<{ method: string; id?: string; body: Record<string, unknown> }> = [];
  const personWrites: string[] = [];
  let failFirstRead = options.firstReadFails === true;
  let failNextUpdate = options.firstUpdateFails === true;
  let failNextCreate = true;
  await page.addInitScript(() => localStorage.setItem('token', 'persona-card-fixture'));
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
          project: { name: '人物卡流程' },
          knowledge: { chapters: [], outlineSummary: '' },
          settings: {},
          personas: people,
        },
      },
    })
  );
  await page.route(`${base}/relation-events`, (route) =>
    route.fulfill({ json: { code: 0, data: [] } })
  );
  await page.route(`${base}/personas**`, (route) => {
    if (route.request().method() !== 'GET') {
      personWrites.push(route.request().method());
      return route.abort();
    }
    return route.fulfill({ json: { code: 0, data: people } });
  });
  await page.route(`${base}/documents`, (route) => {
    if (route.request().method() === 'GET') {
      if (failFirstRead) {
        failFirstRead = false;
        return route.fulfill({ status: 500, json: { code: 1500, msg: '角色卡读取失败' } });
      }
      return route.fulfill({ json: { code: 0, data: docs } });
    }
    const body = route.request().postDataJSON();
    writes.push({ method: route.request().method(), body });
    if (failNextCreate) {
      failNextCreate = false;
      return route.fulfill({ status: 500, json: { code: 1500, msg: '暂时无法创建角色卡' } });
    }
    const created = { ...docs[0]!, ...body, id: 'c-created' };
    docs.push(created);
    return route.fulfill({ json: { code: 0, data: created } });
  });
  await page.route('**/api/documents/*', (route) => {
    const id = route.request().url().split('/').at(-1);
    const body = route.request().postDataJSON();
    writes.push({ method: route.request().method(), id, body });
    if (route.request().method() === 'PUT' && failNextUpdate) {
      failNextUpdate = false;
      return route.fulfill({ status: 500, json: { code: 1500, msg: '暂时无法更新角色卡' } });
    }
    const doc = docs.find((item) => item.id === id);
    if (doc) Object.assign(doc, body);
    return route.fulfill({ json: { code: 0, data: doc } });
  });
  return { projectId, writes, personWrites };
}

test('关联失败后人物仍可读，重试按人物 ID 编辑列表显示的同名角色卡', async ({ page }) => {
  const { projectId, writes, personWrites } = await mockPersonaCards(page, {
    firstReadFails: true,
    firstUpdateFails: true,
  });
  await page.goto(`/projects/${projectId}/personas`);
  const north = page.getByRole('row').filter({ hasText: '北城线' });
  const south = page.getByRole('row').filter({ hasText: '南城线' });
  await expect(north).toContainText('左腕受伤');
  await expect(south).toContainText('深夜巡查');
  await expect(page.getByRole('button', { name: '创建角色卡' })).toHaveCount(0);
  await page.getByRole('button', { name: '卡片', exact: true }).click();
  await expect(page.getByText('关联尚未确认。')).toBeVisible();
  await page.getByRole('button', { name: '表格', exact: true }).click();
  await page.getByRole('button', { name: '重试关联角色卡' }).click();
  await expect(north).toContainText('北城当前卡');
  await expect(south).toContainText('南城当前卡');
  expect(writes).toHaveLength(0);

  await north.getByRole('button', { name: '打开角色卡' }).click();
  const editor = page.getByRole('dialog');
  await expect(editor.getByLabel('文档标题')).toHaveValue('北城当前卡');
  await expect(editor.getByLabel('文档内容')).toHaveValue('北城设定正文');
  await expect(editor.getByLabel('关联人物')).toHaveValue('a');
  await expect(page.getByText('旧孤儿卡')).toBeVisible();
  expect(writes).toHaveLength(0);

  await editor.getByLabel('文档标题').fill('北城整理版');
  await editor.getByLabel('文档内容').fill('北城设定已更新');
  const update = {
    method: 'PUT',
    id: 'a-displayed',
    body: {
      title: '北城整理版',
      docType: 'persona_card',
      personaId: 'a',
      content: '北城设定已更新',
    },
  };
  const save = editor.getByRole('button', { name: '保存修改' });
  await save.click();
  await expect(editor.getByText('暂时无法更新角色卡')).toBeVisible();
  await expect(page).toHaveURL(`/projects/${projectId}/knowledge`);
  await expect(editor.getByLabel('文档标题')).toHaveValue('北城整理版');
  await expect(editor.getByLabel('文档内容')).toHaveValue('北城设定已更新');
  await expect(editor.getByLabel('文档类型')).toHaveValue('persona_card');
  await expect(editor.getByLabel('关联人物')).toHaveValue('a');
  expect(writes).toEqual([update]);
  expect(personWrites).toHaveLength(0);

  await save.click();
  await expect(page).toHaveURL(`/projects/${projectId}/personas?personaId=a`);
  await expect(north).toBeFocused();
  await expect(north).toContainText('北城整理版');
  await expect(north).toContainText('左腕受伤');
  await expect(south).toContainText('南城当前卡');
  await expect(south).toContainText('深夜巡查');
  expect(writes).toEqual([update, update]);
  expect(personWrites).toHaveLength(0);

  await north.getByRole('button', { name: '打开角色卡' }).click();
  await expect(editor.getByLabel('文档内容')).toHaveValue('北城设定已更新');
  await expect(editor.getByLabel('关联人物')).toHaveValue('a');
  expect(writes).toHaveLength(2);
});

test('确认无卡后预填角色卡，取消不写入，保存失败保留输入供重试', async ({ page }) => {
  const { projectId, writes, personWrites } = await mockPersonaCards(page);
  await page.goto(`/projects/${projectId}/personas`);
  const newcomer = page.getByRole('row').filter({ hasText: '新登场' });
  const origin = `/projects/${projectId}/personas?personaId=c`;
  await newcomer.getByRole('button', { name: '创建角色卡' }).click();

  const editor = page.getByRole('dialog');
  await expect(editor.getByLabel('文档类型')).toHaveValue('persona_card');
  await expect(editor.getByLabel('关联人物')).toHaveValue('c');
  await editor.getByLabel('文档标题').fill('放弃的卡');
  await editor.getByRole('button', { name: '取消' }).click();
  await expect(page).toHaveURL(origin);
  await expect(newcomer).toBeFocused();
  expect(writes).toHaveLength(0);

  await newcomer.getByRole('button', { name: '创建角色卡' }).click();
  await expect(page).toHaveURL(`/projects/${projectId}/knowledge`);
  await expect(editor.getByLabel('文档标题')).toHaveValue('');
  await editor.getByLabel('文档标题').fill('林月角色卡');
  await editor.getByLabel('文档内容').fill('林月在出发前核对了路线。');
  await editor.getByRole('button', { name: '创建文档' }).click();
  await expect(editor.getByText('暂时无法创建角色卡')).toBeVisible();
  await expect(editor.getByLabel('文档标题')).toHaveValue('林月角色卡');
  await expect(editor.getByLabel('文档内容')).toHaveValue('林月在出发前核对了路线。');
  await expect(editor.getByLabel('关联人物')).toHaveValue('c');
  await editor.getByRole('button', { name: '创建文档' }).click();

  await expect(page).toHaveURL(origin);
  await expect(newcomer).toBeFocused();
  await expect(newcomer).toContainText('林月角色卡');
  await expect(newcomer).toContainText('随队出发');
  const body = {
    title: '林月角色卡',
    content: '林月在出发前核对了路线。',
    docType: 'persona_card',
    personaId: 'c',
  };
  expect(writes).toEqual([
    { method: 'POST', body },
    { method: 'POST', body },
  ]);
  expect(personWrites).toHaveLength(0);

  await newcomer.getByRole('button', { name: '打开角色卡' }).click();
  await expect(editor.getByLabel('文档内容')).toHaveValue('林月在出发前核对了路线。');
  await expect(editor.getByLabel('关联人物')).toHaveValue('c');
  expect(writes).toHaveLength(2);
});

test('目标列表无法核对时不打开新卡，重试发现关联后打开已存在的卡', async ({ page }) => {
  const { projectId, writes } = await mockPersonaCards(page);
  await page.goto(`/projects/${projectId}/personas`);
  const newcomer = page.getByRole('row').filter({ hasText: '新登场' });
  const create = newcomer.getByRole('button', { name: '创建角色卡' });
  await expect(create).toBeVisible();
  let targetReads = 0;
  await page.route(`**/api/projects/${projectId}/documents`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    targetReads++;
    return route.fulfill({
      json: {
        code: 0,
        data:
          targetReads === 1
            ? { unexpected: [] }
            : [
                {
                  id: 'other-tab',
                  projectId,
                  title: '其他窗口保存的角色卡',
                  content: '保留现有正文',
                  docType: 'persona_card',
                  personaId: 'c',
                },
              ],
      },
    });
  });
  await create.click();
  await expect(page.getByRole('button', { name: '重试关联角色卡' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes).toHaveLength(0);
  await page.getByRole('button', { name: '重试关联角色卡' }).click();
  const editor = page.getByRole('dialog', { name: '编辑文档' });
  await expect(editor.getByLabel('文档标题')).toHaveValue('其他窗口保存的角色卡');
  await expect(editor.getByLabel('文档内容')).toHaveValue('保留现有正文');
  expect(writes).toHaveLength(0);
});

test('离开项目后旧角色卡查询不能在新项目打开编辑器', async ({ page }) => {
  const { projectId, writes } = await mockPersonaCards(page);
  const other = 'persona-cards-other';
  await page.route('**/api/projects', (route) =>
    route.fulfill({ json: { code: 0, data: [{ id: other, name: '另一本书' }] } })
  );
  await page.route(`**/api/projects/${other}/documents`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: [
          {
            id: 'other-doc',
            title: '另一本书的资料',
            content: '独立项目',
            docType: 'other',
            version: 1,
            indexStatus: 'completed',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
    })
  );
  await page.route(`**/api/projects/${other}/personas`, (route) =>
    route.fulfill({ json: { code: 0, data: [{ id: 'c', name: '林月', status: 'draft' }] } })
  );
  await page.goto(`/projects/${projectId}/personas`);
  const create = page
    .getByRole('row')
    .filter({ hasText: '新登场' })
    .getByRole('button', { name: '创建角色卡' });
  await expect(create).toBeVisible();

  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/projects/${projectId}/documents`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await delayed;
    await route.fulfill({ json: { code: 0, data: [] } });
  });
  const started = page.waitForRequest(`**/api/projects/${projectId}/documents`);
  await create.click();
  await started;
  await page.getByRole('link', { name: '全部项目' }).click();
  await page
    .getByRole('article')
    .filter({ hasText: '另一本书' })
    .getByRole('link', { name: '知识库' })
    .click();
  await expect(page.getByText('另一本书的资料', { exact: true })).toBeVisible();
  const finished = page.waitForResponse(`**/api/projects/${projectId}/documents`);
  release();
  await finished;
  await expect(page).toHaveURL(`/projects/${other}/knowledge`);
  await expect(page.getByText('另一本书的资料', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(writes).toHaveLength(0);
});
