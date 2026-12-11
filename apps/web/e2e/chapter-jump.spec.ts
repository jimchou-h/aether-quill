import { expect, test } from '@playwright/test';

test('稀疏章节按实际章号跳转，过滤不影响验证', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
    const { default: ChapterList } = await import('/src/components/chapters/ChapterList.vue');
    document.body.innerHTML = '<div id="jump-test"></div>';
    const selected = ref(1);
    const chapters = [1, 3, 119].map((chapterNo) => ({
      chapterNo,
      title: `章节${chapterNo}`,
      content: '',
      summary: '',
      isLocked: false,
    }));
    createApp({
      setup: () => () =>
        h(ChapterList, {
          chapters,
          selectedChapterNo: selected.value,
          loading: false,
          summarizingChapterNo: null,
          generatingRelationChapterNo: null,
          savingChapterNo: null,
          parsingStructuredChapterNo: null,
          lockingChapterNo: null,
          onSelect: (value: number) => {
            selected.value = value;
          },
        }),
    }).mount('#jump-test');
  });
  const jump = page.getByPlaceholder('章节号');
  await page.getByPlaceholder('搜索章节标题...').fill('章节1');
  await jump.fill('119');
  await jump.press('Enter');
  await expect(page.getByRole('tab', { name: /第119章/ })).toHaveAttribute('aria-selected', 'true');
  for (const value of ['2', '', '1.5']) {
    await jump.fill(value);
    await page.getByRole('button', { name: '跳转' }).click();
    await expect(page.getByRole('alert')).toContainText('请输入存在的整数章号');
    await expect(page.getByRole('tab', { name: /第119章/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  }
});
