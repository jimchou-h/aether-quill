import type { ChapterPendingAction } from '../services/api';
import { formatChapterAfterSaveProgressMessage } from './chapterAfterSave';

export type ChapterPostSaveOutcome = 'ran' | 'skipped' | 'declined' | 'failed';

export interface ChapterPostSaveRunner {
  confirm(actions: ChapterPendingAction[]): boolean;
  run(input: {
    actions: ChapterPendingAction['type'][];
    onProgress(event: { action: string; status: string }): void;
  }): Promise<{ completed: boolean }>;
  onProgress?(message: string): void;
  onComplete?(message: string): void;
  onError?(message: string): void;
}

export async function runChapterPostSaveFlow(
  chapterNo: number,
  pendingActions: ChapterPendingAction[],
  deps: ChapterPostSaveRunner
): Promise<ChapterPostSaveOutcome> {
  if (pendingActions.length === 0) {
    return 'skipped';
  }
  if (!deps.confirm(pendingActions)) {
    return 'declined';
  }

  let result: { completed: boolean };
  try {
    result = await deps.run({
      actions: pendingActions.map((action) => action.type),
      onProgress: (event) => {
        deps.onProgress?.(
          formatChapterAfterSaveProgressMessage(event.action, event.status, chapterNo)
        );
      },
    });
  } catch {
    deps.onError?.(`第 ${chapterNo} 章后处理失败`);
    return 'failed';
  }

  if (!result.completed) {
    deps.onError?.(`第 ${chapterNo} 章后处理未全部完成`);
    return 'failed';
  }

  deps.onComplete?.(`第 ${chapterNo} 章后处理已完成`);
  return 'ran';
}
