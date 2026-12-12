export type PersonaCardLinkDoc = {
  id: string;
  title: string;
  docType?: string;
  personaId?: string | null;
};

export function normalizeDocumentList(payload: unknown): PersonaCardLinkDoc[] | null {
  const items =
    payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  if (
    !Array.isArray(items) ||
    !items.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        item.id.trim() &&
        typeof item.title === 'string' &&
        (item.docType === undefined || typeof item.docType === 'string') &&
        (item.personaId == null || typeof item.personaId === 'string')
    )
  ) {
    return null;
  }
  return items;
}

export function buildLinkedPersonaCardMap(
  documents: PersonaCardLinkDoc[]
): Map<string, PersonaCardLinkDoc> {
  const map = new Map<string, PersonaCardLinkDoc>();
  for (const doc of documents) {
    if ((doc.docType ?? 'other') === 'persona_card' && doc.personaId) {
      map.set(doc.personaId, doc);
    }
  }
  return map;
}

export function linkedPersonaCardTitle(
  map: Map<string, PersonaCardLinkDoc>,
  personaId: string
): string {
  return map.get(personaId)?.title ?? '未关联';
}
