import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ProjectsService } from '../projects/projects.service';
import { PromptTemplatesService } from './prompt-templates.service';

const PROJECT = 'prompt-project';
const ACTOR = 'prompt-editor';

function jsonFixture(t: TestContext) {
  const cwd = process.cwd();
  const databaseUrl = process.env.DATABASE_URL;
  const testRoot = join(cwd, 'tmp');
  mkdirSync(testRoot, { recursive: true });
  const directory = realpathSync(mkdtempSync(join(realpathSync(testRoot), 'aq-prompt-template-')));
  const storage = join(directory, 'data', 'prompt-templates.json');
  process.chdir(directory);
  process.env.DATABASE_URL = '';
  t.after(() => {
    process.chdir(cwd);
    if (databaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = databaseUrl;
    rmSync(directory, { recursive: true, force: true });
  });

  let settingsText = '旧项目设置';
  let failMirror = false;
  const projectService = {
    persistenceReady: Promise.resolve(),
    findOne: () => ({ id: PROJECT }),
    checkAccess: () => ({ projectId: PROJECT, userId: ACTOR, role: 'editor' }),
    getSettings: () => ({ systemPromptText: settingsText }),
    updateSettings: (_id: string, payload: { systemPromptText: string }) => {
      settingsText = payload.systemPromptText;
    },
    commitPromptSystemSetting: async (_id: string, text: string, persist: () => Promise<void>) => {
      await persist();
      if (failMirror) throw new Error('settings write rejected');
      settingsText = text;
    },
  };
  const restart = () =>
    new PromptTemplatesService(projectService as unknown as ProjectsService, {} as PrismaService);
  return {
    service: restart(),
    restart,
    storage,
    settingsText: () => settingsText,
    rejectMirror: (fail: boolean) => {
      failMirror = fail;
    },
  };
}

test('settings failure restores the committed template bytes and keeps runtime on the published version', async (t) => {
  const { service, restart, storage, settingsText, rejectMirror } = jsonFixture(t);
  const template = await service.create(
    PROJECT,
    { name: '系统模板', category: 'system', content: '原发布正文' },
    ACTOR
  );
  await service.publish(PROJECT, template.id, ACTOR);
  const committed = readFileSync(storage, 'utf8');

  rejectMirror(true);
  await assert.rejects(
    async () => service.update(PROJECT, template.id, { content: '失败的草稿' }, ACTOR),
    /settings write rejected/
  );
  assert.equal(readFileSync(storage, 'utf8'), committed);
  assert.equal(service.findById(PROJECT, template.id).content, '原发布正文');
  assert.equal(restart().findById(PROJECT, template.id).content, '原发布正文');
  assert.equal(settingsText(), '原发布正文');

  rejectMirror(false);
  const draft = await service.update(PROJECT, template.id, { content: '重试的新草稿' }, ACTOR);
  assert.equal(draft.version, 2);
  assert.equal(restart().findById(PROJECT, template.id).content, '重试的新草稿');
  assert.equal(restart().resolveProjectSystemPromptText(PROJECT), '原发布正文');
  assert.equal(settingsText(), '重试的新草稿');
});

test('a failed template write cannot expose an unsaved record or change the settings mirror', async (t) => {
  const { service, storage, restart, settingsText } = jsonFixture(t);
  mkdirSync(storage, { recursive: true });
  const payload = { name: '系统模板', category: 'system', content: '仅重试写入' } as const;
  await assert.rejects(async () => service.create(PROJECT, payload, ACTOR));
  assert.deepEqual(service.findByProject(PROJECT), []);
  assert.equal(settingsText(), '旧项目设置');

  rmdirSync(storage);
  const committed = await service.create(PROJECT, payload, ACTOR);
  assert.deepEqual(
    service.findByProject(PROJECT).map((record) => record.id),
    [committed.id]
  );
  assert.equal(restart().resolveProjectSystemPromptText(PROJECT), '仅重试写入');
  assert.equal(settingsText(), '仅重试写入');
});
