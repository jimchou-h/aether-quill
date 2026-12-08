export interface AuthUser {
  userId: string;
  email: string;
  name: string;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 登录与当前用户接口对账号标识的字段名不一致（`user.id` 与 `userId`），
 * 这里统一归一化，避免登录后会话保存依赖后续的用户信息刷新。
 */
export function normalizeAuthUser(payload: unknown): AuthUser | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const data = payload as Record<string, unknown>;
  const userId = readString(data.userId) || readString(data.id);
  if (!userId) {
    return null;
  }

  return {
    userId,
    email: readString(data.email),
    name: readString(data.name),
  };
}
