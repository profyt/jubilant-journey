# API reference

## `createDatabase(options)`

```typescript nocheck
function createDatabase<S extends CollectionSchema>(
  options: CreateDatabaseOptions<S>,
): Promise<DatabaseClient<S>>;
```

### `CreateDatabaseOptions`

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `schema` | `S extends CollectionSchema` | yes | Collection definitions |
| `dbName` | `string` | yes | SharedWorker name + IndexedDB name |
| `sharedWorker` | `string \| URL` | recommended | URL to shared-worker bundle |
| `dedicatedWorker` | `string \| URL` | recommended | URL to dedicated-worker bundle |
| `mode` | `'auto' \| 'shared' \| 'dedicated'` | no | Default `'auto'` |
| `crossTabFallback` | `'auto' \| 'broadcast-channel' \| 'none'` | no | Default `'auto'`: in dedicated mode, relay live changes via `BroadcastChannel` |
| `remote` | `RemoteSyncAdapter \| FetchSyncConfig` | no | Enables sync |
| `onConflict` | `(conflict: Conflict) => void` | no | Inspect hook for push conflicts and pull LWW outcomes (does not change the outcome) |
| `resolveConflict` | `(conflict: EditConflict) => 'local' \| 'remote' \| doc` | no | Merge a remote version with unsynced local edits. See [sync.md](sync.md#resolving-conflicts) |
| `syncOptions` | `SyncOptions` | no | Debounce, backoff, batch size, coalescing, tombstone cleanup. See [sync.md](sync.md#tuning) |

Throws if `window` is undefined (SSR).

### Worker URL exports

```typescript
import { sharedWorkerUrl, dedicatedWorkerUrl } from 'worker-sync-db';
```

`URL` objects pointing at `dist/shared-worker/entry.js` and `dist/dedicated-worker/entry.js`. Used as defaults when `sharedWorker` / `dedicatedWorker` are omitted.

---

## `DatabaseClient<S>`

### `get(collection, id)`

```typescript nocheck
get<C extends keyof S & string>(
  collection: C,
  id: string,
): Promise<InferDoc<S, C> | null>;
```

Returns the document or `null` if missing or soft-deleted.

---

### `put(collection, doc)`

```typescript nocheck
put<C extends keyof S & string>(
  collection: C,
  doc: Record<string, unknown> & { id: string },
): Promise<InferDoc<S, C>>;
```

Upserts a document. Adds `_version`, `_updatedAt`. Enqueues a sync op when `remote` is set. Notifies all subscribed tabs.

---

### `delete(collection, id)`

```typescript nocheck
delete<C extends keyof S & string>(
  collection: C,
  id: string,
): Promise<InferDoc<S, C>>;
```

Soft-deletes (`_deleted: true`). Returns the updated document or throws `NotFound`.

---

### `putMany(collection, docs)`

```typescript nocheck
putMany<C extends keyof S & string>(
  collection: C,
  docs: Array<Record<string, unknown> & { id: string }>,
): Promise<InferDoc<S, C>[]>;
```

Upserts many documents in **one IndexedDB transaction**. Enqueues one sync op per doc when `remote` is set. Broadcasts a `put` change per document (same as `put`). Empty input → `[]`.

---

### `deleteMany(collection, ids)`

```typescript nocheck
deleteMany<C extends keyof S & string>(
  collection: C,
  ids: string[],
): Promise<InferDoc<S, C>[]>;
```

Soft-deletes the given ids in one transaction. **Missing ids are skipped** (no error). Returns the soft-deleted documents. Broadcasts a `delete` change per deleted id.

---

### `clear(collection)`

```typescript nocheck
clear<C extends keyof S & string>(collection: C): Promise<InferDoc<S, C>[]>;
```

Soft-deletes **all non-deleted** documents in the collection (same semantics as repeated `delete`). Returns the soft-deleted documents.

---

### `batch(ops)`

```typescript nocheck
batch(ops: BatchOp[]): Promise<BatchResultItem[]>;

type BatchOp =
  | { type: 'put'; collection: string; doc: Record<string, unknown> & { id: string } }
  | { type: 'putMany'; collection: string; docs: Array<Record<string, unknown> & { id: string }> }
  | { type: 'delete'; collection: string; id: string }
  | { type: 'clear'; collection: string };

type BatchResultItem = {
  type: 'put' | 'delete';
  collection: string;
  id: string;
  doc: DocumentMeta & Record<string, unknown>;
};
```

Apply put / putMany / delete / clear across **one or more collections** in a **single IndexedDB transaction**. Enqueues one sync op per applied write when `remote` is set. Broadcasts a change event per applied op after commit.

**Semantics**

- Missing delete targets are **skipped** (same as `deleteMany`); they do not appear in the result array.
- `clear` soft-deletes every non-deleted doc in that collection (same as `clear(collection)`, but composable with other ops in one tx).
- Soft-delete model and last-write-wins meta (`_version` / `_updatedAt`) — not a CRDT.
- Empty `ops` → `[]`.

**IndexedDB limits (honest)**

- All object stores used by the batch must already exist in the schema; stores are opened **upfront** (IDB cannot open additional stores mid-transaction).
- No nested transactions; one atomic commit for the whole batch (or full abort on storage error).
- Prefer standalone `putMany` / `deleteMany` / `clear` for large **single-collection** bulk writes (same engine path, simpler call site).
- Still no cross-database txs, no schema mutation inside a batch, and no CRDT merge.

---

### `query(collection, opts?)`

```typescript nocheck
query<C extends keyof S & string>(
  collection: C,
  opts?: QueryOptions,
): Promise<InferDoc<S, C>[]>;
```

| `QueryOptions` | Description |
|----------------|-------------|
| `index` | Index name from schema |
| `range` | `IDBKeyRangeInit`: both bounds → `only`/`bound`; only `lower` → `lowerBound`; only `upper` → `upperBound` |
| `limit` | Maximum number of results (after client `filter`/`orderBy` when those are set) |
| `includeDeleted` | Include soft-deleted documents |
| `filter` | Client-side predicate after IDB (not sent to the worker) |
| `orderBy` | Client-side `{ field, direction? }` sort after IDB |

---

### `count(collection, opts?)`

```typescript nocheck
count<C extends keyof S & string>(
  collection: C,
  opts?: Omit<QueryOptions, 'limit'>,
): Promise<number>;
```

Returns how many documents match the same `index` / `range` / `includeDeleted` options as `query` (soft-deleted excluded by default). Prefer this over `query(...).length` for large collections.

---

### `subscribe(collection, listener, filter?)`

```typescript nocheck
subscribe<C extends keyof S & string>(
  collection: C,
  listener: (event: ChangeEvent<InferDoc<S, C>>) => void,
  filter?: { field: string; value: unknown },
): () => void;
```

`ChangeEvent`:

```typescript nocheck
{
  type: 'put' | 'delete';
  collection: string;
  doc: T | null;  // null on delete
  id: string;
}
```

Returns an unsubscribe function. Register in every tab that should receive live updates.

Optional `filter` limits worker fan-out to puts where `doc[field] === value` (deletes are not delivered when a filter is set). Each subscriber has its own filter.

Also receives changes applied from remote `pull` (not only local multi-tab writes).

---

### `syncNow()`

```typescript nocheck
syncNow(): Promise<SyncStatus>;
```

Pushes pending operations, then pulls remote changes. No-op queue flush if `remote` is not configured.

---

### `getSyncStatus()`

```typescript nocheck
getSyncStatus(): Promise<SyncStatus>;
```

```typescript nocheck
interface SyncStatus {
  pending: number;
  /** Ops with `failedReason` after a push conflict */
  failed: number;
  lastSyncAt: number | null;
  lastError: string | null;
  online: boolean;
  /** Next debounced / backoff auto-sync (epoch ms), or null */
  nextSyncAt: number | null;
  /** User pause — auto-sync suspended; `syncNow()` still runs */
  paused: boolean;
}
```

### `getPendingOps()` / `discardPendingOps()` / `discardFailedOps()`

```typescript nocheck
getPendingOps(): Promise<PendingOp[]>;
discardPendingOps(opIds?: string[]): Promise<SyncStatus>;
discardFailedOps(): Promise<SyncStatus>;
```

- `getPendingOps()` — inspect the sync queue (`failedReason` set after push conflicts).
- `discardPendingOps(opIds?)` — remove specific ops, or clear the whole queue when `opIds` is omitted/empty.
- `discardFailedOps()` — remove only conflict-marked ops; retry the rest with `syncNow()`.

### `pauseSync()` / `resumeSync()`

```typescript nocheck
pauseSync(): Promise<SyncStatus>;
resumeSync(): Promise<SyncStatus>;
```

Suspend or resume **automatic** sync (debounce / backoff). Explicit `syncNow()` still runs while paused.

---

### `purgeDeleted(options?)`

```typescript nocheck
purgeDeleted(options?: { olderThanMs?: number }): Promise<number>;
```

Physically removes soft-deleted documents from this device and returns how many. Deletes that are not synced yet are kept. To do this automatically, set `syncOptions.tombstoneTtlMs`.

---

### `requestPersistentStorage()`

```typescript
import { requestPersistentStorage } from 'worker-sync-db';
await requestPersistentStorage(); // boolean
```

Asks the browser not to evict this site's data. Some browsers show a prompt.

---

### `getDiagnostics()`

```typescript nocheck
getDiagnostics(): Promise<DatabaseDiagnostics>;
```

Read-only health snapshot:

| Field | Source |
|-------|--------|
| `workerMode` | Resolved `shared` / `dedicated` |
| `crossTabTransport` | `shared-worker` / `broadcast-channel` / `none` |
| `queueDepth` / `pending` | Sync queue length |
| `lastSyncAt` / `lastError` / `nextSyncAt` / `online` | Same as `getSyncStatus()` |

---

### `onSyncStatusChange(listener)`

```typescript nocheck
onSyncStatusChange(listener: (status: SyncStatus) => void): () => void;
```

Fired when sync status changes (including after `put` / `delete` refresh pending count).

---

### `close()`

```typescript nocheck
close(): void;
```

Sends `disconnect`, closes the port, rejects in-flight RPCs.

---

## Types

### `CollectionSchema` / `defineSchema` / `defineCollection`

```typescript nocheck
type CollectionDef<TDoc = Record<string, unknown>> = {
  keyPath: string;
  indexes?: Record<string, string>;
};

type CollectionSchema = Record<string, CollectionDef>;

function defineSchema<S extends CollectionSchema>(schema: S): S;

function defineCollection<TDoc extends Record<string, unknown>>(def: {
  keyPath: Extract<keyof TDoc, string>;
  indexes?: Record<string, Extract<keyof TDoc, string>>;
}): CollectionDef<TDoc>;

type InferDoc<S, C> = DocumentMeta & /* TDoc or Record<string, unknown> */;
type DocInput<S, C> = Omit<InferDoc<S, C>, '_version' | '_updatedAt' | '_deleted'> & {
  id: string;
};
```

Prefer `defineSchema({ todos: defineCollection<Todo>({ … }) })` so collection names **and** document fields flow into `DatabaseClient`.

### `DocumentMeta`

```typescript nocheck
interface DocumentMeta {
  id: string;
  _version: number;
  _updatedAt: number;
  _deleted?: boolean;
}
```

### `RemoteSyncAdapter`

```typescript nocheck
interface RemoteSyncAdapter {
  pull(cursor: string | null): Promise<{
    changes: RemoteChange[];
    nextCursor: string | null;
  }>;
  push(ops: PendingOp[]): Promise<{
    applied: string[];
    conflicts?: Conflict[];
  }>;
}
```

### `FetchSyncConfig`

```typescript nocheck
interface FetchSyncConfig {
  pullUrl: string;
  pushUrl: string;
  headers?: Record<string, string>;
}
```

---

## Errors

`DatabaseError` with `code`:

| Code | Meaning |
|------|---------|
| `NotFound` | Document missing on delete |
| `WorkerDead` | SharedWorker / Worker failed to load |
| `SchemaMismatch` | Incompatible schema change for same `dbName` (e.g. `keyPath` change). Additive changes (new stores/indexes) migrate automatically. |
| `NotConnected` | Port closed |
| `Timeout` | RPC exceeded timeout (default 30s) |
| `InvalidRequest` | Unknown request or aborted |
| `StorageError` | IndexedDB / sync failure |

---

## Low-level API

For advanced integration without `createDatabase`:

- `connectSharedWorker(options)` → `PortBridge`
- `connectDedicatedWorker(options)` → `PortBridge`
- `PortBridge.call(request)` — typed RPC
- `PortBridge.onEvent(listener)` — worker events

See `src/client/PortBridge.ts` and `src/shared/protocol.ts`.
