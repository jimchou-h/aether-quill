import type { PersonaItem } from '../services/api';
import { formatPersonaStateDisplay } from './personaStateDisplay';

export function chapterPersonaStates(
  personas: PersonaItem[],
  chapterNo: number,
  contentHash?: string
) {
  return personas
    .filter(
      (persona) =>
        persona.appearedChapterNos?.includes(chapterNo) ||
        persona.chapterStates?.some((state) => state.chapterNo === chapterNo && state.appeared)
    )
    .map((persona) => {
      const states = (persona.chapterStates ?? [])
        .filter((state) => state.chapterNo <= chapterNo)
        .sort((a, b) => b.chapterNo - a.chapterNo);
      const state = states[0];
      if (!state)
        return { id: persona.id, name: persona.name, label: '本章状态缺失', text: '暂无状态' };
      const label =
        state.chapterNo < chapterNo
          ? `沿用第${state.chapterNo}章状态`
          : !contentHash || !state.sourceContentHash || state.sourceContentHash !== contentHash
            ? '状态已过期'
            : '本章状态';
      return {
        id: persona.id,
        name: persona.name,
        label,
        text: formatPersonaStateDisplay(state.summaryLine),
      };
    });
}
