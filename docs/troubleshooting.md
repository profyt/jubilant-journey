# Troubleshooting

## `SchemaMismatch`

**Cause:** A tab connected with an **incompatible** schema for the same `dbName` (for example changing a collection `keyPath`, or changing an existing index’s key path).

**Compatible (auto-migrated on connect):** adding collections, adding indexes, removing collections.

**Fix:**

- Prefer additive schema changes; tabs on the old and new schema can run side by side until they reload.
- For breaking changes (`keyPath` / index path), use a new `dbName` (or wipe IndexedDB) and document the migration for users.
- Use `describeSchemaChange(previous, next)` to check compatibility in tooling.
- Full checklist: [migrations.md](migrations.md).
- Clear IndexedDB in DevTools during development.

## Changes not appearing in another tab

**Checklist:**

1. `db.getCrossTabTransport()` is not `'none'` (set by `crossTabFallback: 'none'` in dedicated mode).
2. Second tab called `db.subscribe('collection', listener)`.
3. Same `dbName` and origin.
4. In shared mode, the SharedWorker is still running (DevTools → Application → Shared workers).

## `SharedWorker is not supported` (older Android Chrome / WebViews)

Safari has SharedWorker since 16.0 (macOS and iOS). Older Chrome for Android versions and some WebViews lack it. With `mode: 'auto'`, the client falls back to a **dedicated** worker per tab.

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  mode: 'auto', // → dedicated when SharedWorker is missing
  // crossTabFallback: 'auto', // default — BroadcastChannel relay in dedicated mode
});

db.getWorkerMode(); // 'shared' | 'dedicated'
db.getCrossTabTransport(); // 'shared-worker' | 'broadcast-channel' | 'none'
```

| Transport | Meaning |
|-----------|---------|
| `shared-worker` | One SharedWorker sends changes to every subscribed tab |
| `broadcast-channel` | Dedicated worker + `BroadcastChannel` change relay between tabs |
| `none` | No cross-tab live updates (`crossTabFallback: 'none'`) |

In the fallback, BroadcastChannel relays only `subscribe` change events. Each tab has its own sync runner, and a Web Lock serializes sync runs across tabs.

## `Port closed` or worker failed to load

**Cause:** SharedWorker script returned 404 or failed to parse. Common with:

```typescript
// Wrong in Vite apps — alias is not applied to new URL(...)
new URL('worker-sync-db/shared-worker', import.meta.url)
```

The worker `error` handler closes the port; the next RPC throws `Port closed`.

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
- See [bundlers.md](bundlers.md).

## `createDatabase requires a browser environment`

Called during SSR or in Node tests without `window`. Initialize only in `useEffect` / client entry.

## Sync never completes / `pending` stays high

1. Check `await db.getDiagnostics()` (worker mode, transport, `queueDepth`, `lastError`) or `getSyncStatus()`.
2. Verify leader tab is open (delegate mode).
3. Confirm push returns `applied` opIds matching queued `opId`s.
4. Network offline: `status.online === false` until `online` event.

## IndexedDB `QuotaExceededError`

Common in Safari private mode or full disk. Catch storage errors and warn users; reduce stored payload size.

## DevTools

| Tool | Location |
|------|----------|
| SharedWorker console | Application → Shared workers → your `dbName` |
| IndexedDB | Application → IndexedDB → `dbName` |
| Pending sync ops | `sync_queue` object store |

## Timeouts (`DbError: Timeout`)

Default RPC timeout is 30 seconds. Large pull payloads or blocked main thread on leader tab can delay delegate responses. Keep adapter `pull`/`push` fast or increase timeout via low-level `PortBridge` options.
