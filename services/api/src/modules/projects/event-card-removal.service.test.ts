import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectsService } from './projects.service';

test('旧 JSON 工作区升级后移除事件卡并保留章节和关系事件，重启仍可读取', () => {
  const originalCwd = process.cwd();
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const root = mkdtempSync(join(tmpdir(), 'aq-event-removal-'));
  const dataDir = join(root, 'data');
  const file = join(dataDir, 'project-workspaces.json');
  const time = '2026-01-01T00:00:00.000Z';
  mkdirSync(dataDir);
  const legacy = {
    projects: [{ id: 'p1', name: '书', description: '', createdAt: time, updatedAt: time }],
    members: [],
    settings: {
      p1: {
        systemPromptText: '设定',
        activePersonaId: null,
        updatedAt: time,
        contentSafetyCustomRules: null,
        parseStructuredInfoOnSave: false,
        futureSetting: { preserve: '值' },
        eventCardMemoryEnabled: true,
        generateEventCardsOnSave: true,
      },
    },
    personas: { p1: [] },
    knowledge: {
      p1: {
        outlineSummary: '大纲',
        chapters: [
          { chapterNo: 1, title: '一', content: '正文', summary: '摘要', updatedAt: time },
        ],
        indexVersion: 0,
        lastIndexedAt: null,
      },
    },
    indexJobs: {},
    summarizeJobs: {},
    identityRelations: {},
    relationEvents: {
      p1: [
        {
          id: 'r1',
          projectId: 'p1',
          protagonist: '甲',
          counterparty: '乙',
          actors: ['甲', '乙'],
          summary: '重逢',
          chapterNo: 1,
          createdAt: time,
          updatedAt: time,
          deletedAt: null,
        },
      ],
    },
    eventCards: { p1: [{ id: 'e1', beat: '伏笔' }] },
    futureData: { preserve: ['原样'] },
  };
  writeFileSync(file, JSON.stringify(legacy));
  try {
    delete process.env.DATABASE_URL;
    process.chdir(root);
    const first = new ProjectsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    assert.equal(first.getRelationEvents('p1').length, 1);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal('eventCards' in saved, false);
    assert.equal('eventCardMemoryEnabled' in saved.settings.p1, false);
    assert.equal('generateEventCardsOnSave' in saved.settings.p1, false);
    assert.equal(saved.knowledge.p1.chapters[0].content, '正文');
    assert.equal(saved.knowledge.p1.chapters[0].summary, '摘要');
    assert.equal(saved.settings.p1.parseStructuredInfoOnSave, false);
    assert.equal(saved.settings.p1.contentSafetyCustomRules, null);
    assert.deepEqual(saved.settings.p1.futureSetting, { preserve: '值' });
    assert.deepEqual(saved.futureData, { preserve: ['原样'] });
    assert.equal(saved.relationEvents.p1[0].summary, '重逢');
    const restarted = new ProjectsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    assert.equal(restarted.getRelationEvents('p1')[0].summary, '重逢');
    const afterRestart = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(afterRestart.settings.p1.parseStructuredInfoOnSave, false);
    assert.equal(afterRestart.settings.p1.contentSafetyCustomRules, null);
    assert.deepEqual(afterRestart.futureData, { preserve: ['原样'] });
  } finally {
    process.chdir(originalCwd);
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    unlinkSync(file);
    rmdirSync(dataDir);
    rmdirSync(root);
  }
});

test('PG 模式也清理旧 JSON 镜像，缺失的无关字段在两次 JSON 启动后仍缺失', () => {
  const originalCwd = process.cwd();
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const root = mkdtempSync(join(tmpdir(), 'aq-event-removal-pg-'));
  const dataDir = join(root, 'data');
  const file = join(dataDir, 'project-workspaces.json');
  const time = '2026-01-01T00:00:00.000Z';
  mkdirSync(dataDir);
  const legacy = {
    projects: [{ id: 'p1', name: '书', description: '', createdAt: time, updatedAt: time }],
    members: [],
    settings: {
      p1: {
        systemPromptText: '设定',
        activePersonaId: null,
        updatedAt: time,
        eventCardMemoryEnabled: true,
      },
    },
    personas: { p1: [] },
    knowledge: {},
    indexJobs: {},
    summarizeJobs: {},
    relationEvents: {},
    identityRelations: {},
    eventCards: { p1: [{ id: 'e1', beat: '伏笔' }] },
    futureData: { preserve: true },
  };
  writeFileSync(file, JSON.stringify(legacy));
  try {
    process.chdir(root);
    process.env.DATABASE_URL = 'postgresql://unused.invalid/test';
    new ProjectsService({} as never, {} as never, {} as never, {} as never, {} as never);
    let saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal('eventCards' in saved, false);
    assert.equal('eventCardMemoryEnabled' in saved.settings.p1, false);
    assert.equal('contentSafetyCustomRules' in saved.settings.p1, false);
    assert.deepEqual(saved.futureData, { preserve: true });
    delete process.env.DATABASE_URL;
    new ProjectsService({} as never, {} as never, {} as never, {} as never, {} as never);
    new ProjectsService({} as never, {} as never, {} as never, {} as never, {} as never);
    saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal('contentSafetyCustomRules' in saved.settings.p1, false);
    assert.deepEqual(saved.futureData, { preserve: true });
  } finally {
    process.chdir(originalCwd);
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    unlinkSync(file);
    rmdirSync(dataDir);
    rmdirSync(root);
  }
});
