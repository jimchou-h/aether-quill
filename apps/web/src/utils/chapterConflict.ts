export function isChapterConflict(error: unknown): boolean {
  const response = error as { code?: number; response?: { status?: number } } | null;
  return response?.code === 1307 || response?.response?.status === 409;
}
