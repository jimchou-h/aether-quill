import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildAppearingPersonaInjection } from './appearing-persona-injection';

it('omits only the linked card selected as evidence and keeps state', () => {
  const input = {
    appearingNames: ['林策'],
    currentChapterNo: 5,
    personas: [
      { id: 'p1', name: '林策', profile: '备用简介', state: '冷静', status: 'published' as const },
    ],
    knowledgeDocuments: [
      { id: 'd1', title: '林策', content: '独有卡正文', docType: 'persona_card', personaId: 'p1' },
    ],
  };
  const selected = buildAppearingPersonaInjection({ ...input, evidenceDocumentIds: ['d1'] });
  assert.doesNotMatch(selected.text, /独有卡正文|备用简介/);
  assert.match(selected.text, /冷静/);
  for (const ids of [[], ['other-card']]) {
    assert.match(
      buildAppearingPersonaInjection({ ...input, evidenceDocumentIds: ids }).text,
      /独有卡正文/
    );
  }
});

it('keeps an evidence reference when no dynamic state exists', () => {
  const result = buildAppearingPersonaInjection({
    appearingNames: ['林策'],
    personas: [{ id: 'p1', name: '林策', status: 'published' }],
    knowledgeDocuments: [
      { id: 'd1', title: '林策', content: '卡正文', docType: 'persona_card', personaId: 'p1' },
    ],
    evidenceDocumentIds: ['d1'],
  });
  assert.match(result.text, /见检索证据/);
  assert.doesNotMatch(result.text, /卡正文/);
});
