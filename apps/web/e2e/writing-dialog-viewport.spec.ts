import { expect, test } from '@playwright/test';

test('检索预览在短视口内滚动并保留操作', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 400 });
  await page.goto('/');
  await page.evaluate(async () => {
    const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
    const { default: Antd } = await import('/node_modules/.vite/deps/ant-design-vue.js');
    const { default: Dialog } =
      await import('/src/components/workbench/RetrievalPreviewDialog.vue');
    document.body.innerHTML = '<div id="dialog-test"></div>';
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: String(i),
      title: `证据${i}`,
      preview: '长内容'.repeat(100),
      pool: 'other_docs',
      selected: false,
    }));
    createApp({
      render: () =>
        h(Dialog, {
          visible: true,
          loading: false,
          result: { items, tokenUsed: 1, tokenBudget: 100 },
        }),
    })
      .use(Antd)
      .mount('#dialog-test');
  });
  const dialog = page.getByRole('dialog');
  const body = dialog.locator('.ant-modal-body');
  const backgroundPosition = await page.evaluate(() => window.scrollY);
  await expect(dialog.getByText('证据19')).toBeAttached();
  await body.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(dialog.getByText('证据19')).toBeInViewport();
  await expect(dialog.getByRole('button', { name: '确认并生成' })).toBeInViewport();
  await expect(dialog.locator('.ant-modal-footer button').first()).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(backgroundPosition);
  await dialog.getByText('证据19').click();
  await expect(dialog.locator('.ant-checkbox-checked')).toHaveCount(1);
});

test('前文提示的长内容可滚动且操作保持可达', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 400 });
  const projectId = 'viewport-fixture';
  await page.addInitScript(() => localStorage.setItem('token', 'fixture'));
  await page.route('**/api/**', (route) => route.abort());
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { code: 0, data: { userId: 'author', name: '作者' } } }));
  await page.route(`**/api/projects/${projectId}/workspace`, (route) => route.fulfill({ json: { code: 0, data: { project: { name: '测试' }, knowledge: { outlineSummary: '', chapters: [{ chapterNo: 106, title: '前章', content: '正文', summary: '' }] }, settings: {}, personas: [] } } }));
  await page.route(`**/api/projects/${projectId}/documents`, (route) => route.fulfill({ json: { code: 0, data: [] } }));
  await page.route(`**/api/projects/${projectId}/prompt-config`, (route) => route.fulfill({ json: { code: 0, data: { systemPromptText: '' } } }));
  await page.route(`**/api/projects/${projectId}/write-context-readiness?*`, (route) => route.fulfill({ json: { code: 0, data: { chapterNo: 107, priorChapterExists: true, priorChaptersMissingSummary: Array.from({ length: 100 }, (_, i) => i + 1), priorChapterMissingPersonaStates: Array.from({ length: 100 }, (_, i) => `人物${i}`), recommendedActions: [] } } }));
  await page.goto(`/projects/${projectId}/workbench`);
  await page.getByRole('spinbutton', { name: /章节号/ }).fill('107');
  await page.getByRole('textbox', { name: '本章目标' }).fill('测试目标');
  await page.getByRole('button', { name: /生成章节大纲/ }).click();
  const dialog = page.getByRole('dialog', { name: '前文上下文提示' });
  const body = dialog.locator('.wb-readiness-body');
  const position = await page.evaluate(() => window.scrollY);
  await body.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(dialog.getByText(/人物99/)).toBeInViewport();
  await expect(dialog.getByRole('button', { name: '仍继续生成' })).toBeInViewport();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(position);
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toBeHidden();
});
