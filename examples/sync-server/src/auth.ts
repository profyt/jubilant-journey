/** Returns the user id for a request, or null to answer 401. */
export type Authenticate = (request: Request) => Promise<string | null>;

/**
 * Development only: fixed tokens from `SYNC_TOKENS="token:userId,token:userId"`.
 * Replace it with your own check, for example verifying a session or a JWT.
 */
export function tokenAuth(config: string | undefined): Authenticate {
  const users = new Map<string, string>();
  for (const pair of (config ?? '').split(',')) {
    if (!pair.trim()) continue;
    const colon = pair.indexOf(':');
    const token = pair.slice(0, colon).trim();
    const userId = pair.slice(colon + 1).trim();
    if (colon < 0 || !token || !userId || users.has(token)) {
      throw new Error('SYNC_TOKENS must be unique "token:userId" pairs separated by commas');
    }
    users.set(token, userId);
  }
  if (users.size === 0) {
    throw new Error('Set SYNC_TOKENS, for example "<random token>:alice" (see .env.example)');
  }
  return async (request) => {
    const match = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '');
    return (match && users.get(match[1]!)) ?? null;
  };
}
