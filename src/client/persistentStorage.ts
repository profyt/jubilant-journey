/**
 * Ask the browser not to evict this site's data under storage pressure.
 * Matters most for edits that have not been synced yet. Some browsers show a
 * prompt, so call it after the user has done something worth keeping.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
    return false;
  }
  return (
    (await navigator.storage.persisted()) || (await navigator.storage.persist())
  );
}
