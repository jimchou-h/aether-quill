import assert from 'node:assert/strict';
import test from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { NextChapterDiscussionController } from './next-chapter-discussion.controller';
import { ProjectsController } from './projects.controller';

const request = { user: { userId: 'viewer' } };
const task = { chapterNo: 12, goal: '准备渡河', pov: '三人称' };

function readOnlyProject() {
  return {
    checkAccess(projectId: string, userId: string, roles: string[]) {
      assert.equal(projectId, 'project-a');
      assert.equal(userId, 'viewer');
      assert.deepEqual(roles, ['owner', 'editor']);
      throw new NotFoundException('未找到项目');
    },
  };
}

function responseWithoutStream() {
  return {
    writeHead() {
      assert.fail('权限拒绝应发生在建立 SSE 前');
    },
  };
}

test('大纲入口在 viewer 权限拒绝时不建立 SSE', async () => {
  const service = {
    ...readOnlyProject(),
    writeChapterOutlineStream() {
      assert.fail('权限拒绝应发生在写作调用前');
    },
  };
  const controller = new ProjectsController(service as never, {} as never);
  await assert.rejects(
    controller.writeChapterOutline(
      'project-a',
      task,
      request as never,
      responseWithoutStream() as never
    ),
    NotFoundException
  );
});

test('讨论正文入口在 viewer 权限拒绝时不复核资料或建立 SSE', async () => {
  const discussion = {
    reconcileDraftSources() {
      assert.fail('权限拒绝应发生在复核资料前');
    },
  };
  const controller = new NextChapterDiscussionController(
    discussion as never,
    readOnlyProject() as never,
    {} as never
  );
  await assert.rejects(
    controller.generateDraftFromDiscussion(
      'project-a',
      { task, confirmedOutlineText: '作者确认的大纲' },
      request as never,
      responseWithoutStream() as never
    ),
    NotFoundException
  );
});
