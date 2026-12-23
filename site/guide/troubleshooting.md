# Troubleshooting

## `SchemaMismatch`

**Cause:** The schema changed a collection `keyPath` or an existing index’s key path under the same `dbName`. Added or removed collections and new indexes are compatible and do not cause this error.

**Fix:**

- Prefer additive changes; tabs on the old and new schema can run side by side.
- Use a new `dbName` for changed key paths.
- Clear IndexedDB in DevTools during development.

## Changes not appearing in another tab

**Checklist:**

1. `db.getCrossTabTransport()` is not `'none'` (set by `crossTabFallback: 'none'` in dedicated mode).
2. Second tab called `db.subscribe('collection', listener)`.
3. Same `dbName` and origin.
4. In shared mode, the SharedWorker is still running (DevTools → Application → Shared workers).

## `SharedWorker is not supported`

Chromium, Firefox and Safari 16+ support SharedWorker. Older Chrome for Android versions and some WebViews lack it.

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  mode: 'auto', // falls back to dedicated
  dedicatedWorker: dedicatedWorkerUrl,
});
```

In this mode each tab has its own worker. Live changes still reach other tabs over `BroadcastChannel` (default `crossTabFallback: 'auto'`), and a Web Lock serializes sync runs across tabs.

## `Port closed` or worker failed to load

**Cause:** SharedWorker script returned 404 or failed to parse. Common with:

```typescript
// Wrong in Vite apps — alias is not applied to new URL(...)
new URL('worker-sync-db/shared-worker', import.meta.url)
```

**Fix:**

```typescript
import { createDatabase, sharedWorkerUrl, dedicatedWorkerUrl } from 'worker-sync-db';

await createDatabase({
  schema,
  dbName: 'my-app',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
});
// or omit both — they are the defaults
```

- Build the library: `npm run build` in package root (required for `file:../..` link).
- See [Install & bundlers](/guide/bundlers).

## `createDatabase requires a browser environment`

Called during SSR or in Node tests without `window`. Initialize only in `useEffect` / client entry.

## Sync never completes / `pending` stays high

1. Check `status.lastError` via `getSyncStatus()`.
2. Verify leader tab is open (delegate mode).
3. Confirm push returns `applied` opIds matching queued `opId`s.
4. Network offline: `status.online === false` until `online` event.

## IndexedDB `QuotaExceededError`

Common in Safari private mode or full disk. Catch storage errors and warn users; reduce stored payload size.

## Diagnostics

1. Check `await db.getDiagnostics()` (worker mode, transport, `queueDepth`, `lastError`) or `getSyncStatus()`.
2. For push conflicts: inspect `getPendingOps()` (`failedReason`), then `discardFailedOps()` and `syncNow()`.

## DevTools

| Tool | Location |
|------|----------|
| SharedWorker console | Application → Shared workers → your `dbName` |
| IndexedDB | Application → IndexedDB → `dbName` |
| Pending sync ops | `sync_queue` object store |

## Timeouts (`DbError: Timeout`)

Default RPC timeout is 30 seconds. Large pull payloads or a blocked main thread on the leader tab can delay delegate responses. Keep adapter `pull`/`push` fast.
