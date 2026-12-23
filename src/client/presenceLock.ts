/**
 * Hold a Web Lock for as long as this tab lives. The browser releases it when
 * the tab closes or crashes, which is how the SharedWorker notices.
 * Resolves to null where Web Locks are unavailable (insecure contexts).
 */
export async function holdPresenceLock(
  dbName: string,
): Promise<{ name: string; release: () => void } | null> {
  if (typeof navigator === 'undefined' || !navigator.locks) return null;

  const name = `worker-sync-db:${dbName}:tab:${crypto.randomUUID()}`;
  return new Promise((resolve) => {
    navigator.locks
      .request(
        name,
        () =>
          new Promise<void>((release) => {
            resolve({ name, release });
          }),
      )
      .catch(() => resolve(null));
  });
}
