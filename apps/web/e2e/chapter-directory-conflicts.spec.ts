import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

const projectId = 'directory-draft-fixture';
const authorId = 'directory-author';
const url = `/projects/${projectId}/chapters`;
const base = `**/api/projects/${projectId}`;
const body = '目录变动前的正文';
const contentHash = createHash('sha256').update(body).digest('hex');
const originalChapter = {
  chapterId: 'coral',
  chapterNo: 2,
  title: '珊瑚港',
  content: body,
  contentHash,
  updatedAt: '2026-12-12T00:00:00Z',
};
const editedContent = '移动后也要保存这份正文';
const editedHash = createHash('sha256').update(editedContent).digest('hex');

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('token', 'directory-fixture'));
  await context.route('https://fonts.googleapis.com/**', (route) => route.abort());
  await context.route('**/api/**', (route) => route.abort());
  await context.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { code: 0, data: { userId: authorId, name: '作者' } } })
  );
});

test('另一个标签页插入章节后，正文保存跟随已移动章节且保留新插入章', async ({ context, page }) => {
  let directoryVersion = 'before-insert';
  let chapters = [{ ...originalChapter }];
  const afterSave: unknown[] = [];
  page.on('dialog', (dialog) => dialog.accept());
  await context.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '目录并发' },
          knowledge: { chapters, chapterDirectoryVersion: directoryVersion, outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await context.route(`${base}/knowledge/chapters/insert`, async (route) => {
    const request = route.request().postDataJSON();
    expect(request.expectedDirectoryVersion).toBe('before-insert');
    const inserted = {
      ...originalChapter,
      chapterId: 'new-at-two',
      content: request.content,
      title: request.title,
    };
    chapters = [inserted, { ...originalChapter, chapterNo: 3 }];
    directoryVersion = 'after-insert';
    await route.fulfill({ json: { code: 0, data: { ...inserted, pendingActions: [] } } });
  });
  await context.route(`${base}/knowledge/chapters`, async (route) => {
    const request = route.request().postDataJSON();
    expect(request.chapterNo).toBe(2);
    expect(request.expectedEditBasis).toEqual({
      title: originalChapter.title,
      contentHash,
      chapterId: originalChapter.chapterId,
    });
    const chapter = { ...chapters[1]!, content: request.content, contentHash: editedHash };
    chapters = [chapters[0]!, chapter];
    await route.fulfill({
      json: {
        code: 0,
        data: {
          ...chapter,
          pendingActions: [{ type: 'persona', label: '更新人物', estimatedTokens: 1 }],
        },
      },
    });
  });
  await context.route(`${base}/knowledge/chapters/3/after-save`, (route) => {
    afterSave.push(route.request().postDataJSON());
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: {"event":"done","completed":true}\n\n',
    });
  });

  await page.goto(url);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('textarea.field-textarea').last().fill(editedContent);
  await expect(page.getByText('已暂存', { exact: true })).toBeVisible();
  const other = await context.newPage();
  await other.goto(url);
  await other.getByRole('button', { name: '新增章节' }).click();
  await other.locator('input[type=number]').fill('2');
  await other.getByPlaceholder('例如：第1章 雾港夜巡').fill('新加入的章节');
  await other.getByPlaceholder('粘贴此前写好的正文内容').fill('新加入的正文');
  await other.getByRole('button', { name: '保存章节', exact: true }).click();
  await expect(other.getByText('新加入的正文', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect
    .poll(() => afterSave)
    .toEqual([
      { actions: ['persona'], expectedContentHash: editedHash, expectedChapterId: 'coral' },
    ]);
  await expect(page.getByRole('heading', { name: '第3章 · 珊瑚港' })).toBeVisible();
  await expect(page.getByText(editedContent, { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /第\s*2\s*章/ }).click();
  await expect(page.getByText('新加入的正文', { exact: true })).toBeVisible();
});

test('旧目录拒绝新增时保留表单和已有草稿，且允许作者确认刷新目录后再提交', async ({
  context,
  page,
}) => {
  let directoryVersion = 'visible-before-conflict';
  const requests: unknown[] = [];
  await context.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '目录并发' },
          knowledge: {
            chapters: [originalChapter],
            chapterDirectoryVersion: directoryVersion,
            outlineSummary: '',
          },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await context.route(`${base}/knowledge/chapters/insert`, (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: { code: 1307, message: '章节目录已变化，请刷新后重试' },
    });
  });
  await page.goto(url);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('textarea.field-textarea').last().fill('需要保留的章内草稿');
  await expect(page.getByText('已暂存', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新增章节' }).click();
  directoryVersion = 'updated-by-other-tab';
  await page.getByPlaceholder('例如：第1章 雾港夜巡').fill('新的标题');
  const insertEditor = page.getByPlaceholder('粘贴此前写好的正文内容');
  await insertEditor.fill('需要保留的新增正文');
  await page.getByRole('button', { name: '保存章节', exact: true }).click();
  await expect(page.getByRole('button', { name: '刷新目录并保留输入' })).toBeVisible();
  await expect(insertEditor).toHaveValue('需要保留的新增正文');
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ expectedDirectoryVersion: 'visible-before-conflict' });
  await page.getByRole('button', { name: '刷新目录并保留输入' }).click();
  await expect(insertEditor).toHaveValue('需要保留的新增正文');
  expect(requests).toHaveLength(1);
  await page.getByRole('button', { name: '保存章节', exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({ expectedDirectoryVersion: 'updated-by-other-tab' });
  await page.reload();
  await page.getByRole('button', { name: '恢复草稿', exact: true }).click();
  await expect(page.locator('textarea.field-textarea').last()).toHaveValue('需要保留的章内草稿');
});

test('旧版浏览器草稿可恢复，原章被替换后仍能找回原稿', async ({ context, page }) => {
  let chapters = [
    originalChapter,
    { ...originalChapter, chapterNo: 3, chapterId: 'duplicate-content' },
  ];
  await context.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '旧版草稿' },
          knowledge: { chapters, outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await page.addInitScript(
    ({ authorId, projectId, originalChapter }) => {
      if (localStorage.getItem('directory-legacy-draft-seeded')) return;
      const request = indexedDB.open('aether-quill-chapter-drafts', 2);
      request.onupgradeneeded = () => {
        request.result
          .createObjectStore('drafts', { keyPath: 'id' })
          .createIndex('by-chapter', ['scope', 'chapterNo']);
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('drafts', 'readwrite');
        tx.objectStore('drafts').put({
          id: 'old-draft',
          scope: JSON.stringify([authorId, projectId]),
          chapterNo: originalChapter.chapterNo,
          title: originalChapter.title,
          content: '升级前暂存的正文',
          basisTitle: originalChapter.title,
          basisContent: originalChapter.content,
          changedAt: 1000,
        });
        tx.oncomplete = () => {
          localStorage.setItem('directory-legacy-draft-seeded', 'true');
          db.close();
        };
      };
    },
    { authorId, projectId, originalChapter }
  );
  await page.goto(url);
  await page.getByText('查看无法匹配到章节的本地草稿', { exact: true }).click();
  await expect(page.getByText('升级前暂存的正文', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: /第\s*2\s*章/ }).click();
  await expect(page.getByRole('button', { name: '恢复草稿', exact: true })).toHaveCount(0);

  chapters = [originalChapter];
  await page.reload();
  await page.getByRole('button', { name: '恢复草稿', exact: true }).click();
  await expect(page.locator('textarea.field-textarea').last()).toHaveValue('升级前暂存的正文');
  await expect(page.getByText('已暂存', { exact: true })).toBeVisible();
  chapters = [{ ...originalChapter, chapterId: 'different', title: '新章节', content: '新正文' }];
  await page.reload();
  await page.getByText('查看无法匹配到章节的本地草稿', { exact: true }).click();
  await expect(page.getByText('升级前暂存的正文', { exact: true })).toBeVisible();
  await expect(page.getByText('新正文', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '恢复草稿', exact: true })).toHaveCount(0);
});

test('导入冲突后重新预览保留选章，确认只提交所选覆盖基准', async ({ context, page }) => {
  const chapters = [
    { chapterNo: 2, title: '覆盖现有章节', contentLength: 6, contentPreview: '覆盖内容' },
    { chapterNo: 3, title: '跳过选中的章节', contentLength: 8, contentPreview: '跳过内容' },
  ];
  let previewRuns = 0;
  const confirmRequests: unknown[] = [];
  await context.route(`${base}/workspace`, (route) =>
    route.fulfill({
      json: {
        code: 0,
        data: {
          project: { name: '导入冲突' },
          knowledge: { chapters: [originalChapter], outlineSummary: '' },
          settings: {},
          personas: [],
        },
      },
    })
  );
  await context.route(`${base}/knowledge/chapters/import/preview`, (route) => {
    previewRuns += 1;
    return route.fulfill({
      json: {
        code: 0,
        data: {
          totalChars: 20,
          detectedCount: 2,
          chapters,
          chapterDirectoryVersion: `directory-${previewRuns}`,
          existingChapterVersions: [
            { chapterNo: 2, chapterId: 'coral', updatedAt: `version-${previewRuns}` },
            { chapterNo: 3, chapterId: 'other', updatedAt: `other-version-${previewRuns}` },
          ],
        },
      },
    });
  });
  await context.route(`${base}/knowledge/chapters/import/confirm`, (route) => {
    confirmRequests.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: { code: 1307, message: '已有章节发生变化' },
    });
  });

  await page.goto(url);
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('button', { name: '导入小说', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'book.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('第2章 a\n正文\n第3章 b\n正文'),
  });
  await page
    .locator('.preview-item')
    .filter({ hasText: '跳过选中的章节' })
    .getByRole('button', { name: '删除', exact: true })
    .click();
  const confirm = page.getByRole('button', { name: '确认导入 1 个章节', exact: true });
  await confirm.click();
  await expect(confirm).toBeDisabled();
  await page.getByRole('button', { name: '刷新预览并保留选择' }).click();
  await expect(confirm).toBeEnabled();
  await expect(page.getByText('跳过选中的章节', { exact: true })).toHaveCount(0);
  expect(confirmRequests).toHaveLength(1);
  await confirm.click();
  await expect.poll(() => confirmRequests.length).toBe(2);
  expect(confirmRequests).toMatchObject([
    {
      chapterNos: [2],
      expectedDirectoryVersion: 'directory-1',
      expectedChapterVersions: [{ chapterNo: 2, chapterId: 'coral', updatedAt: 'version-1' }],
    },
    {
      chapterNos: [2],
      expectedDirectoryVersion: 'directory-2',
      expectedChapterVersions: [{ chapterNo: 2, chapterId: 'coral', updatedAt: 'version-2' }],
    },
  ]);
});
