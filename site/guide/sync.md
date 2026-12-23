# Remote / BYO sync

worker-sync-db uses an **offline-first** model with optional bring-your-own backend sync.

1. `put` / `delete` write to IndexedDB immediately.
2. When `remote` is configured, each mutation is appended to `sync_queue` as a `PendingOp` (local-only DBs do not enqueue).
3. `syncNow()` (also scheduled after writes) pushes pending ops, then pulls remote changes.
4. Remote changes are applied and **broadcast** to subscribed tabs as `change` events.

When two devices edit the same document, the last write wins by default (`_updatedAt`, then `_version`). To merge the edits instead, pass [`resolveConflict`](/guide/recipes#merge).

<SyncFlow />

## Delegate vs fetch

### Delegate mode (`RemoteSyncAdapter`)

Use when you need custom auth, retries, or non-REST protocols. Functions run on the **leader tab** (first connected tab with `syncCapable: true`). Other tabs only receive `SyncStatus` broadcasts.

```typescript
import { createDatabase, sharedWorkerUrl, dedicatedWorkerUrl } from 'worker-sync-db';

const db = await createDatabase({
  schema,
  dbName: 'my-app',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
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
      console.warn('LWW', conflict.outcome, conflict.collection, conflict.id);
    }
  },
});
```

### Fetch mode (`FetchSyncConfig`)

Use for simple REST endpoints without custom client logic. HTTP runs inside the SharedWorker via `fetch()`. Push and pull LWW inspect conflicts use the same `onConflict` hook (default LWW unchanged).

```typescript
remote: {
  pullUrl: '/api/sync/pull',
  pushUrl: '/api/sync/push',
  headers: { Authorization: `Bearer ${token}` },
}
```

## Beyond the basics

Working code for each of these is in the [recipes](/guide/recipes).

| Need | Option |
|------|--------|
| Tokens that expire | `remote.getHeaders({ unauthorized })`: called before each request, and again after a `401` |
| Remote changes right away | `remote.eventsUrl` (server-sent events) or `subscribe(onChange)` in an adapter |
| Your own merge rules | `resolveConflict({ local, remote })` returns `'local'`, `'remote'` or a merged document |
| Batching, timing, cleanup | `syncOptions` |

Several pending edits to one document are pushed as the latest one; `syncOptions.coalesce: false` turns this off.

Full guide with examples: [docs/sync.md](https://github.com/profyt/jubilant-journey/blob/main/docs/sync.md). Ready server on Hono and Postgres: [examples/sync-server](https://github.com/profyt/jubilant-journey/tree/main/examples/sync-server). To check your own server: `npx worker-sync-db-conformance --help`.

## Backend contract

### Push request body

```json
{
  "ops": [
    {
      "opId": "uuid",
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

Applied `opId`s are removed from the local queue. Optional push `conflicts` trigger `onConflict` with `{ kind: 'push', ... }`. Pull LWW against an existing local doc also emits `{ kind: 'lww', outcome, local, remote, ... }` after LWW has decided (for logging; use `resolveConflict` to change the outcome).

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

`nextCursor` is stored in IndexedDB meta and sent on the next pull.

## SyncStatus

```typescript
db.onSyncStatusChange((status) => {
  console.log(status.pending, status.nextSyncAt, status.paused, status.lastError);
});

await db.pauseSync();
await db.resumeSync();
await db.syncNow(); // works while paused
```

| Field | Meaning |
|-------|---------|
| `pending` | Ops waiting in sync queue |
| `failed` | Ops marked with `failedReason` after a push conflict |
| `lastSyncAt` | Timestamp of last successful sync |
| `lastError` | Last error message or null |
| `nextSyncAt` | Next auto-sync (debounce/backoff), or `null` |
| `online` | `navigator.onLine` in worker |
| `paused` | User paused automatic sync |

## Demo server

The [live demo](https://profyt.github.io/jubilant-journey/) runs two devices against a small simulated server: [`demoServer.ts`](https://github.com/profyt/jubilant-journey/blob/main/examples/vite-react-todos/src/sync/demoServer.ts).
