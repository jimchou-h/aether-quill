export const workbenchForms = new Map<
  string,
  {
    chapterNo: number;
    goal: string;
    pov: string;
    mustIncludeText: string;
    avoidText: string;
    targetWords: number;
    unlimitedWords: boolean;
    customCharacter: string;
    appearingCharacters: string[];
    selectedEventIds: string[];
  }
>();

export const workbenchTasks = new Map<
  string,
  {
    chapterNo: number;
    goal: string;
    pov: string;
    mustInclude: string[];
    avoid: string[];
    targetWords?: number;
    appearingCharacters: string[];
    selectedEventIds: string[];
  }
>();
