export const lighthouseTitle = '北湾灯塔';
export const stationTitle = '赤沙驿站';
export const chapterText = 'AQ425_RETRIEVAL_CHAPTER 林舟去北湾灯塔检查夜间航标。';
export const lighthouseFirstVersion = '北湾灯塔正式资料。旧记录使用黄色信号。';
export const lighthouseSecondVersion = '北湾灯塔正式资料。正式信号是蓝色灯号。';
export const stationText = '赤沙驿站正式资料。旅客必须携带足够的清水。';
export const lighthouseQuery = '核对北湾灯塔的信号';

export function smokeEmbedding(text) {
  if (text.includes(lighthouseTitle)) {
    return text.includes('正式资料') ? [0.85, 0.5267827, 0] : [1, 0, 0];
  }
  if (text.includes(stationTitle)) return [0, 1, 0];
  return [1, 0, 0];
}
