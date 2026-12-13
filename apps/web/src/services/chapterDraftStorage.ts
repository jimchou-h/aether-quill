import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export interface ChapterLocalDraft {
  id: string;
  scope: string;
  chapterId?: string;
  chapterNo: number;
  title: string;
  content: string;
  basisTitle: string;
  basisContent: string;
  basisContentHash?: string;
  changedAt: number;
}

export type ChapterDraftPointer = Pick<ChapterLocalDraft, 'id' | 'changedAt'>;

export interface ChapterEditSubmission {
  chapterNo: number;
  title: string;
  content: string;
  draft: ChapterLocalDraft;
  restoredFrom?: ChapterDraftPointer;
}

interface ChapterDraftDatabase extends DBSchema {
  drafts: {
    key: string;
    value: ChapterLocalDraft;
    indexes: { 'by-chapter': [string, number] };
  };
}

let connection: Promise<IDBPDatabase<ChapterDraftDatabase>> | undefined;

function database() {
  if (!connection) {
    connection = openDB<ChapterDraftDatabase>('aether-quill-chapter-drafts', 2, {
      upgrade(db, oldVersion, _newVersion, tx) {
        const drafts =
          oldVersion === 0
            ? db.createObjectStore('drafts', { keyPath: 'id' })
            : tx.objectStore('drafts');
        drafts.createIndex('by-chapter', ['scope', 'chapterNo']);
      },
      blocking(_oldVersion, _newVersion, event) {
        (event.target as IDBDatabase).close();
        connection = undefined;
      },
      terminated() {
        connection = undefined;
      },
    }).catch((error) => {
      connection = undefined;
      throw error;
    });
  }
  return connection;
}

export async function listProjectChapterDrafts(scope: string): Promise<ChapterLocalDraft[]> {
  const db = await database();
  const chapterNumbersInScope = IDBKeyRange.bound([scope, 0], [scope, Number.MAX_VALUE]);
  const drafts = await db.getAllFromIndex('drafts', 'by-chapter', chapterNumbersInScope);
  return drafts.sort((a, b) => b.changedAt - a.changedAt);
}

export async function putChapterDraft(record: ChapterLocalDraft): Promise<void> {
  const db = await database();
  const tx = db.transaction('drafts', 'readwrite');
  const current = await tx.store.get(record.id);
  if (!current || current.changedAt < record.changedAt) await tx.store.put(record);
  await tx.done;
}

export async function deleteChapterDraft(id: string, changedAt?: number): Promise<void> {
  const db = await database();
  const tx = db.transaction('drafts', 'readwrite');
  const current = await tx.store.get(id);
  if (current && (changedAt === undefined || current.changedAt === changedAt)) {
    await tx.store.delete(id);
  }
  await tx.done;
}
