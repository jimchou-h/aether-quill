export function buildPublishedIndexFilter(docs: unknown[]) {
  return docs.flatMap((doc) => {
    if (!doc || typeof doc !== 'object' || !('id' in doc) || typeof doc.id !== 'string' || !doc.id)
      return [];
    if (!('publishedIndexAttemptId' in doc)) return [];
    const attempt = doc.publishedIndexAttemptId;
    const document = { key: 'document_id', match: { value: doc.id } };
    if (attempt === null) return [{ must: [document, { is_empty: { key: 'index_attempt_id' } }] }];
    if (typeof attempt !== 'string' || !attempt) return [];
    return [{ must: [document, { key: 'index_attempt_id', match: { value: attempt } }] }];
  });
}
