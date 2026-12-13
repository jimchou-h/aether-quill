import assert from 'node:assert/strict';
import { describe, it, before, after, mock } from 'node:test';
import axios from 'axios';
import { BadRequestException } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeDocType } from './documents-type.util';
import { DocumentsService } from './documents.service';
import { DocumentsController } from './documents.controller';

describe('normalizeDocType', () => {
  it('defaults to other for invalid values', () => {
    assert.equal(normalizeDocType(undefined), 'other');
    assert.equal(normalizeDocType('invalid'), 'other');
  });

  it('accepts persona_card', () => {
    assert.equal(normalizeDocType('persona_card'), 'persona_card');
  });
});

describe('DocumentsService personaId persistence (AQ-364)', () => {
  const PROJECT_ID = 'project-1';
  const KNOWN_PERSONA_ID = 'persona-1';

  let originalCwd: string;
  let tempDir: string;
  let service: DocumentsService;

  before(() => {
    originalCwd = process.cwd();
    tempDir = mkdtempSync(join(tmpdir(), 'aq-documents-service-test-'));
    process.chdir(tempDir);

    const projectsServiceStub = {
      findOne: (projectId: string) => ({ id: projectId }),
      checkAccess: () => undefined,
      getPersonas: () => [{ id: KNOWN_PERSONA_ID, name: '林晚' }],
    };
    service = new DocumentsService(projectsServiceStub as never, {} as never);
  });

  after(() => {
    process.chdir(originalCwd);
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function createAndCleanup(
    payload: Parameters<DocumentsService['create']>[1]
  ): ReturnType<DocumentsService['create']> {
    const doc = await service.create(PROJECT_ID, payload);
    // 清理自动索引 debounce 定时器，避免测试进程遗留写盘副作用
    await service.remove(doc.id);
    return doc;
  }

  it('publishes only the current indexing attempt and ignores late callbacks', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    const doc = await service.create(PROJECT_ID, { title: 'Test', content: 'First' });
    try {
      await service.reindex(doc.id);
      const first = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      await service.update(doc.id, { content: 'Second' });
      await service.reindex(doc.id);
      const second = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      await service.update(doc.id, { content: 'Second' });
      const result = await service.commitIndexResult(doc.id, {
        status: 'completed',
        ...second,
        chunks: [{ id: 'new', content: 'Second' }],
      });
      assert.equal(result.publishedIndexAttemptId, second.attemptId);
      assert.equal(result.indexStatus, 'completed');
      await service.commitIndexResult(doc.id, { status: 'failed', ...first });
      await service.commitIndexResult(doc.id, {
        status: 'completed',
        ...first,
        chunks: [{ id: 'old', content: 'First' }],
      });
      await service.commitIndexResult(doc.id, { status: 'failed' });
      await service.commitIndexResult(doc.id, { status: 'failed', ...second });
      assert.equal(doc.indexStatus, 'completed');
      assert.equal(doc.publishedIndexAttemptId, second.attemptId);
      assert.equal(service.getChunks(doc.id)[0].id, 'new');
    } finally {
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('keeps the published index visible until persistence succeeds and permits retry', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    const doc = await service.create(PROJECT_ID, { title: 'Test', content: 'First' });
    try {
      await service.reindex(doc.id);
      const attempt = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      let rejectWrite!: (error: Error) => void;
      const persist = mock.method(
        service as unknown as {
          persistStateAndAwaitPgSync: (options?: { onPersisted?: () => void }) => Promise<void>;
        },
        'persistStateAndAwaitPgSync',
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectWrite = reject;
          })
      );
      const pending = service.commitIndexResult(doc.id, {
        status: 'completed',
        ...attempt,
        chunks: [{ id: 'new', content: 'First' }],
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(service.getChunks(doc.id).length, 0);
      assert.equal(doc.indexStatus, 'indexing');
      assert.equal(doc.indexAttemptId, attempt.attemptId);
      rejectWrite(new Error('write failed'));
      await assert.rejects(pending, /write failed/);
      assert.equal(service.getChunks(doc.id).length, 0);
      assert.equal(doc.indexAttemptId, attempt.attemptId);
      persist.mock.restore();
      await service.commitIndexResult(doc.id, {
        status: 'completed',
        ...attempt,
        chunks: [{ id: 'new', content: 'First' }],
      });
      assert.equal(service.getChunks(doc.id)[0].id, 'new');
    } finally {
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('serializes updates behind a pending index publication', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    const doc = await service.create(PROJECT_ID, { title: 'Test', content: 'First' });
    try {
      await service.reindex(doc.id);
      const attempt = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      let finishWrite!: () => void;
      const persist = mock.method(
        service as unknown as {
          persistStateAndAwaitPgSync: (options?: { onPersisted?: () => void }) => Promise<void>;
        },
        'persistStateAndAwaitPgSync',
        (options: { onPersisted?: () => void } | undefined) =>
          new Promise<void>((resolve) => {
            finishWrite = () => {
              options?.onPersisted?.();
              resolve();
            };
          })
      );
      const publication = service.commitIndexResult(doc.id, {
        status: 'completed',
        ...attempt,
        chunks: [{ id: 'new', content: 'First' }],
      });
      await new Promise((resolve) => setImmediate(resolve));
      const update = service.update(doc.id, { content: 'Second' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(doc.content, 'First');
      assert.equal(doc.indexStatus, 'indexing');
      persist.mock.restore();
      finishWrite();
      await publication;
      await update;
      assert.equal(doc.content, 'Second');
      assert.equal(doc.publishedIndexAttemptId, attempt.attemptId);
      assert.equal(service.getChunks(doc.id)[0].id, 'new');
    } finally {
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('persists concurrent publications for different documents in JSON', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    const first = await service.create(PROJECT_ID, { title: 'First', content: 'First' });
    const second = await service.create(PROJECT_ID, { title: 'Second', content: 'Second' });
    try {
      await Promise.all([service.reindex(first.id), service.reindex(second.id)]);
      await Promise.all(
        [first, second].map((doc) =>
          service.commitIndexResult(doc.id, {
            status: 'completed',
            version: doc.indexAttemptVersion!,
            attemptId: doc.indexAttemptId!,
            chunks: [{ id: doc.id + '-chunk', content: doc.content }],
          })
        )
      );
      const saved = JSON.parse(readFileSync(join(tempDir, 'data', 'documents.json'), 'utf8'));
      for (const doc of [first, second]) {
        assert.equal(
          saved.documents.find((item: { id: string }) => item.id === doc.id).indexStatus,
          'completed'
        );
        assert.equal(saved.chunks[doc.id][0].id, doc.id + '-chunk');
      }
    } finally {
      await service.remove(first.id);
      await service.remove(second.id);
      post.mock.restore();
    }
  });

  it('preserves the JSON snapshot when publication serialization fails', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    const doc = await service.create(PROJECT_ID, { title: 'Test', content: 'First' });
    try {
      await service.reindex(doc.id);
      const attempt = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      const path = join(tempDir, 'data', 'documents.json');
      const before = readFileSync(path, 'utf8');
      await assert.rejects(
        service.commitIndexResult(doc.id, {
          status: 'completed',
          ...attempt,
          chunks: [{ id: 'new', content: 'First', metadata: { invalid: BigInt(1) } }],
        })
      );
      assert.equal(readFileSync(path, 'utf8'), before);
      assert.equal(doc.indexAttemptId, attempt.attemptId);
      assert.equal(service.getChunks(doc.id).length, 0);
      await service.commitIndexResult(doc.id, {
        status: 'completed',
        ...attempt,
        chunks: [{ id: 'new', content: 'First' }],
      });
      assert.equal(service.getChunks(doc.id)[0].id, 'new');
    } finally {
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('keeps the published version with old chunks during a new failed attempt', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    const doc = await service.create(PROJECT_ID, { title: 'Test', content: 'V1' });
    try {
      await service.reindex(doc.id);
      const first = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      await service.commitIndexResult(doc.id, {
        status: 'completed',
        ...first,
        chunks: [{ id: 'v1', content: 'V1', metadata: { publishedIndexVersion: 999 } }],
      });
      assert.equal(doc.publishedIndexVersion, first.version);
      assert.equal(service.getChunks(doc.id)[0].metadata.publishedIndexVersion, first.version);
      await service.update(doc.id, { content: 'V2' });
      await service.reindex(doc.id);
      const second = { version: doc.indexAttemptVersion!, attemptId: doc.indexAttemptId! };
      assert.equal(doc.publishedIndexVersion, first.version);
      await service.commitIndexResult(doc.id, { status: 'failed', ...second });
      assert.equal(doc.publishedIndexVersion, first.version);
      assert.equal(service.getChunks(doc.id)[0].metadata.publishedIndexVersion, first.version);
      const restored = new DocumentsService(
        { findOne: (id: string) => ({ id }) } as never,
        {} as never
      );
      assert.equal(restored.findById(doc.id).publishedIndexVersion, first.version);
      assert.equal(restored.getChunks(doc.id)[0].metadata.publishedIndexVersion, first.version);
    } finally {
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('does not infer a published version for a legacy unversioned callback', async () => {
    const doc = await service.create(PROJECT_ID, { title: 'Legacy', content: 'Old' });
    try {
      const path = join(tempDir, 'data', 'documents.json');
      const snapshot = JSON.parse(readFileSync(path, 'utf8'));
      const saved = snapshot.documents.find((item: { id: string }) => item.id === doc.id);
      delete saved.indexAttemptId;
      delete saved.indexAttemptVersion;
      delete saved.versionedIndexing;
      writeFileSync(path, JSON.stringify(snapshot));
      const restored = new DocumentsService(
        { findOne: (id: string) => ({ id }) } as never,
        {} as never
      );
      const published = await restored.commitIndexResult(doc.id, {
        status: 'completed',
        chunks: [{ id: 'old', content: 'Old', metadata: { publishedIndexVersion: 999 } }],
      });
      assert.equal(published.publishedIndexVersion, null);
      assert.equal(restored.getChunks(doc.id)[0].metadata.publishedIndexVersion, undefined);
    } finally {
      await service.remove(doc.id);
    }
  });

  it('restores the committed JSON attempt when the API restarts before dispatch', async () => {
    let received!: (value: { version: number; attemptId: string }) => void;
    const dispatch = new Promise<{ version: number; attemptId: string }>((resolve) => {
      received = resolve;
    });
    const post = mock.method(
      axios,
      'post',
      async (
        _url: string,
        data: {
          version: number;
          attemptId: string;
        }
      ) => {
        received(data);
        return { data: {} } as never;
      }
    );
    const doc = await service.create(PROJECT_ID, { title: 'Recover', content: 'Saved' });
    const restored = new DocumentsService(
      {
        findOne: (id: string) => ({ id }),
        getPendingJsonProjectDocumentCleanup: () => [],
      } as never,
      {} as never
    );
    try {
      assert.equal(post.mock.callCount(), 0);
      assert.ok(doc.indexAttemptId);
      await restored.onModuleInit();
      const receipt = await dispatch;
      assert.equal(receipt.version, doc.version);
      assert.equal(receipt.attemptId, doc.indexAttemptId);
    } finally {
      restored.onModuleDestroy();
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('exposes unknown and known published versions in list and detail reads', async () => {
    const doc = await service.create(PROJECT_ID, { title: 'Read', content: 'Content' });
    const controller = new DocumentsController(service);
    const request = { user: { userId: 'owner' } };
    const post = mock.method(axios, 'post', async () => ({ data: {} }) as never);
    try {
      assert.equal((await controller.findOne(doc.id, request)).publishedIndexVersion, null);
      assert.equal(
        (await controller.findAll(PROJECT_ID, request)).find((item) => item.id === doc.id)
          ?.publishedIndexVersion,
        null
      );
      await service.reindex(doc.id);
      const version = doc.indexAttemptVersion!;
      await service.commitIndexResult(doc.id, {
        status: 'completed',
        version,
        attemptId: doc.indexAttemptId!,
        chunks: [],
      });
      assert.equal((await controller.findOne(doc.id, request)).publishedIndexVersion, version);
      assert.equal(
        (await controller.findAll(PROJECT_ID, request)).find((item) => item.id === doc.id)
          ?.publishedIndexVersion,
        version
      );
    } finally {
      await service.remove(doc.id);
      post.mock.restore();
    }
  });

  it('create stores personaId when it references a persona in the project', async () => {
    const doc = await service.create(PROJECT_ID, {
      title: '角色卡：林晚',
      content: '设定内容',
      docType: 'persona_card',
      personaId: KNOWN_PERSONA_ID,
    });
    try {
      assert.equal(doc.personaId, KNOWN_PERSONA_ID);
    } finally {
      await service.remove(doc.id);
    }
  });

  it('create defaults personaId to null when omitted', async () => {
    const doc = await createAndCleanup({
      title: '角色卡：苏眠',
      content: '设定内容',
      docType: 'persona_card',
    });
    assert.equal(doc.personaId, null);
  });

  it('create rejects personaId that does not exist in the project', async () => {
    await assert.rejects(
      () =>
        service.create(PROJECT_ID, {
          title: '角色卡：无名氏',
          content: '设定内容',
          docType: 'persona_card',
          personaId: 'not-a-real-persona',
        }),
      (error: unknown) => error instanceof BadRequestException
    );
  });

  it('update stores personaId on an existing persona_card document', async () => {
    const doc = await service.create(PROJECT_ID, {
      title: '角色卡：安然',
      content: '设定内容',
      docType: 'persona_card',
    });
    try {
      const updated = await service.update(doc.id, { personaId: KNOWN_PERSONA_ID });
      assert.equal(updated.personaId, KNOWN_PERSONA_ID);
    } finally {
      await service.remove(doc.id);
    }
  });

  it('update clears personaId when explicitly set to null', async () => {
    const doc = await service.create(PROJECT_ID, {
      title: '角色卡：沈知',
      content: '设定内容',
      docType: 'persona_card',
      personaId: KNOWN_PERSONA_ID,
    });
    try {
      const updated = await service.update(doc.id, { personaId: null });
      assert.equal(updated.personaId, null);
    } finally {
      await service.remove(doc.id);
    }
  });

  it('leaves personaId untouched when the field is omitted from update', async () => {
    const doc = await service.create(PROJECT_ID, {
      title: '角色卡：顾言',
      content: '设定内容',
      docType: 'persona_card',
      personaId: KNOWN_PERSONA_ID,
    });
    try {
      const updated = await service.update(doc.id, { title: '角色卡：顾言（修订）' });
      assert.equal(updated.personaId, KNOWN_PERSONA_ID);
    } finally {
      await service.remove(doc.id);
    }
  });
});
