# Remote sync

## Overview

worker-sync-db uses an **offline-first** model:

1. `put` / `delete` write to IndexedDB immediately.
2. When `remote` is configured, each mutation is appended to `sync_queue` as a `PendingOp` (local-only DBs do not enqueue).
3. After writes, sync is **debounced** (~300ms) via `scheduleSync`. Explicit `syncNow()` runs immediately.
4. On sync failure, the worker schedules an **exponential backoff** retry (with jitter), exposed as `SyncStatus.nextSyncAt`. Auto-sync pauses while `online: false` and resumes on `online`. Call `pauseSync()` / `resumeSync()` to suspend or resume automatic sync without going offline (`SyncStatus.paused`).
5. Remote changes are applied: by default the last write wins (`_updatedAt`, then `_version`), or your [`resolveConflict`](#resolving-conflicts) decides. They are then **broadcast** to subscribed tabs as `change` events.

## Delegate vs fetch

```mermaid
sequenceDiagram
  participant SW as SharedWorker
  participant Main as Leader tab
  participant API as Backend

  Note over SW: push phase
  SW->>Main: sync:push ops
  Main->>API: POST /push
  API-->>Main: applied opIds
  Main->>SW: sync:push:result

  Note over SW: pull phase
  SW->>Main: sync:pull cursor
  Main->>API: GET /pull
  API-->>Main: changes
  Main->>SW: sync:pull:result
  SW->>SW: merge into IDB
```

### Delegate mode (`RemoteSyncAdapter`)

Use when you need custom auth, retries, or non-REST protocols.

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  remote: {
    async pull(cursor) {
      const res = await fetch(`/api/sync/pull?cursor=${cursor ?? ''}`);
      return res.json();
    },
    async push(ops) {
      const res = await fetch('/api/sync/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops }),
      });
      return res.json();
    },
  },
  onConflict: (conflict) => {
    if (conflict.kind === 'push') {
      console.warn('Push conflict', conflict.opId, conflict.reason);
    } else {
      // LWW inspect — default strategy already applied; re-`put` to override.
      console.warn('LWW', conflict.outcome, conflict.collection, conflict.id);
    }
  },
});
```

If `pull` or `push` throws, the sync fails: `lastError` is set, the queue and cursor are kept, and a retry is scheduled with backoff.

Functions run on the **leader tab** (first connected tab with `syncCapable: true`). Other tabs only receive `SyncStatus` broadcasts.

### Fetch mode (`FetchSyncConfig`)

Use for simple REST endpoints without custom client logic.

```typescript
remote: {
  pullUrl: '/api/sync/pull',
  pushUrl: '/api/sync/push',
  // Auth / custom headers are forwarded on push and pull:
  headers: {
    Authorization: `Bearer ${token}`,
    'X-Tenant-Id': tenantId,
  },
},
onConflict: (conflict) => {
  // Inspect only. To merge, use `resolveConflict`.
  if (conflict.kind === 'push') {
    console.warn('Push conflict', conflict.opId, conflict.reason);
  } else if (conflict.outcome === 'remote-applied') {
    // Optional “resolve”: write preferred fields again after inspect.
    console.info('Remote overwrote local', conflict.id, conflict.local, conflict.remote);
  }
},
```

HTTP runs inside the SharedWorker via `fetch()`. Push and LWW inspect conflicts are broadcast as `conflict` events so `onConflict` runs in the app tab (same option as delegate mode).

## Fresh auth tokens

`headers` are fixed when the database opens. For tokens that expire, use `getHeaders`. It runs in a tab before every request. After a `401` it is called once more with `unauthorized: true` and the request is repeated.

```typescript
remote: {
  pullUrl: '/api/sync/pull',
  pushUrl: '/api/sync/push',
  getHeaders: async ({ unauthorized }) => ({
    Authorization: `Bearer ${await getAccessToken({ refresh: unauthorized })}`,
  }),
},
```

## Hearing about remote changes

Without a signal, changes made elsewhere arrive with the next sync. Two ways to get them right away:

- **Fetch mode:** set `eventsUrl` to a server-sent events endpoint. Any event with a `data:` line triggers a sync; its contents are ignored. The library reconnects by itself. Send a comment (`: ping`) at least once a minute, because a connection that is silent for 90 seconds is reopened.
- **Delegate mode:** implement `subscribe(onChange)` over WebSocket, SSE or anything else, and return an unsubscribe function.

One connection serves all tabs.

```typescript
remote: {
  pull: async () => ({ changes: [], nextCursor: null }), // as above
  push: async () => ({ applied: [] }), // as above
  subscribe(onChange) {
    const socket = new WebSocket('/api/changes');
    socket.onmessage = onChange;
    return () => socket.close();
  },
},
```

## Resolving conflicts

By default the later write wins. Pass `resolveConflict` to decide yourself when the server has a new version of a document that also has unsynced edits here:

```typescript
resolveConflict: ({ collection, id, local, remote }) => {
  if (remote._deleted) return 'remote';
  return { ...remote, title: local.title }; // or 'local' / 'remote'
},
```

- The result is saved locally and pushed as a new version, newer than both sides.
- For documents without unsynced edits, the server's version is always taken, whatever the clocks say.
- If the document is edited while the handler runs, the handler is called again.
- If it throws, the sync fails and is retried; nothing is lost.
- Before pushing, the client first pulls, so that a later edit cannot replace the other side's version unseen. If another device pushes in the moment between, a last-write-wins server still keeps only the later write. To rule that out, let the server report a conflict when an op's `base` is not the version it stores: the client then pulls and merges.
- It has 30 seconds to answer, so do not wait for the user in it. To ask the user, keep one side now and `put` the chosen version later.

## Tuning

```typescript
syncOptions: {
  debounceMs: 300,          // wait after a write
  baseBackoffMs: 1000,      // first retry
  maxBackoffMs: 30_000,
  pushBatchSize: 100,       // most ops per push
  coalesce: true,           // send only the latest op per document
  tombstoneTtlMs: undefined, // e.g. 30 days: drop synced deletes locally
},
```

With `coalesce`, several pending edits to one document are pushed as the latest one. Set it to `false` if the server needs every step.

Edits that have not been synced exist only on this device. Call `requestPersistentStorage()` to ask the browser not to evict them.

## Backend contract

A ready server on Hono and Postgres: [examples/sync-server](../examples/sync-server). To check your own server, run `npx worker-sync-db-conformance --help`.

Rules a server must follow:

1. **Remember `opId`s.** A push may be repeated after a lost response. Answer a known `opId` with `applied` and change nothing.
2. **Put every op in `applied` or `conflicts`.** Others stay queued and are sent again.
3. **Return deletes** as `kind: 'delete'`; do not drop the document from `pull`.
4. **Order changes by a revision assigned at commit**, not by `_updatedAt`. Clocks on devices differ, and a time-based cursor skips changes.

### Push request body

```json
{
  "ops": [
    {
      "opId": "uuid",
      "seq": 12,
      "base": { "version": 1, "updatedAt": 1716999000000 },
      "collection": "todos",
      "kind": "put",
      "doc": {
        "id": "1",
        "title": "Milk",
        "status": "open",
        "_version": 2,
        "_updatedAt": 1717000000000
      }
    }
  ]
}
```

### Push response

```json
{
  "applied": ["opId-1", "opId-2"],
  "conflicts": [{ "opId": "opId-3", "reason": "version mismatch" }]
}
```

Ops arrive in write order; `seq` is their increasing number on that device (absent on ops queued before this field existed). `base` is the revision the edit was made on, or `null` for a new document. Applied `opId`s are removed from the local queue. Optional push `conflicts` trigger `onConflict` with `{ kind: 'push', opId, reason }`.

On pull, when a remote change competes with an existing local doc, `onConflict` also receives `{ kind: 'lww', outcome: 'local-wins' | 'remote-applied', collection, id, local, remote, reason }` **after** LWW has already decided. This is inspect-only (not a CRDT resolver); re-`put` if the app wants a different final value.

### Pull response

```json
{
  "changes": [
    {
      "collection": "todos",
      "kind": "put",
      "doc": {
        "id": "1",
        "title": "Milk",
        "status": "done",
        "_version": 3,
        "_updatedAt": 1717000001000
      }
    }
  ],
  "nextCursor": "cursor-token-or-null",
  "hasMore": false
}
```

`nextCursor` is stored in IndexedDB meta and sent on the next pull. With `hasMore: true` the client pulls the next page at once; the cursor is saved after every page.

## Demo server / REST starter

- Demo with two devices: [examples/vite-react-todos/src/sync/demoServer.ts](../examples/vite-react-todos/src/sync/demoServer.ts)
- **REST + auth headers starter:** [examples/vite-react-rest-starter](../examples/vite-react-rest-starter) — `FetchSyncConfig` with `Authorization` and a Vite mock `/api/sync/*`

## SyncStatus

Subscribe for UI indicators (queue depth, next attempt, pause):

```typescript
db.onSyncStatusChange((status) => {
  console.log({
    queueDepth: status.pending,
    failed: status.failed,
    nextSyncAt: status.nextSyncAt,
    paused: status.paused,
    online: status.online,
    lastError: status.lastError,
  });
});

await db.pauseSync();   // stop debounce / backoff
await db.resumeSync();  // schedule soon when online
await db.syncNow();     // still works while paused — also the retry path

// After push conflicts (ops stay queued with failedReason):
const pending = await db.getPendingOps();
await db.discardFailedOps();           // drop conflicted ops
await db.discardPendingOps(['op-id']); // or drop specific / all
await db.syncNow();                    // retry remaining
```

| Field | Meaning |
|-------|---------|
| `pending` | Ops waiting in sync queue (queue depth) |
| `failed` | Subset of pending with `failedReason` after a push conflict |
| `lastSyncAt` | Timestamp of last successful sync |
| `lastError` | Last error message or null |
| `nextSyncAt` | Epoch ms when the next auto-sync (debounce/backoff) will run, or `null` |
| `online` | `navigator.onLine` in worker |
| `paused` | User paused automatic sync via `pauseSync()` |
