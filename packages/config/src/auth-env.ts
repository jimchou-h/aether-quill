const DEVELOPMENT_JWT_SECRET = 'aether-quill-secret-key';
const PRODUCTION_SECRET_MIN_LENGTH = 32;
const PLACEHOLDER_PREFIX =
  /^(?:change[-_ ]*me|replace(?:[-_ ]|$)|your(?:[-_ ]|$)|example(?:[-_ ]|$)|placeholder(?:[-_ ]|$)|sample(?:[-_ ]|$))/i;

export function assertProductionAuthCredential(
  name: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (env.NODE_ENV !== 'production') return;
  const value = env[name]?.trim() ?? '';
  if (value.length < PRODUCTION_SECRET_MIN_LENGTH || PLACEHOLDER_PREFIX.test(value)) {
    throw new Error(`${name} must be an explicit production credential of at least 32 characters`);
  }
}

export function resolveApiJwtSecret(env: NodeJS.ProcessEnv = process.env): string {
  assertProductionAuthCredential('JWT_SECRET', env);
  return env.JWT_SECRET || DEVELOPMENT_JWT_SECRET;
}

export function resolveProjectUsageSigningSecret(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NODE_ENV !== 'production') return resolveApiJwtSecret(env);

  assertProductionAuthCredential('RAG_GATEWAY_TOKEN', env);
  return env.RAG_GATEWAY_TOKEN!.trim();
}
