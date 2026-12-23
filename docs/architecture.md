# Architecture

## Components

| Component | Location | Role |
|-----------|----------|------|
| `createDatabase` | `src/client/createDatabase.ts` | Public API, wraps `PortBridge` |
| `PortBridge` | `src/client/PortBridge.ts` | RPC + events on `MessagePort` |
| `SharedWorkerBridge` | `src/client/SharedWorkerBridge.ts` | `new SharedWorker()` + connect |
| `MessageRouter` | `src/shared-worker/MessageRouter.ts` | Request dispatch |
| `ClientRegistry` | `src/shared-worker/ClientRegistry.ts` | Port map, subscriptions, fan-out |
| `DbEngine` | `src/shared-worker/DbEngine.ts` | IndexedDB CRUD |
| `RemoteSync` | `src/shared-worker/RemoteSync.ts` | Push/pull loop |

Dedicated worker reuses the same router/engine via an internal `MessageChannel` (`src/dedicated-worker/entry.ts`).

## Multi-tab fan-out

```mermaid
sequenceDiagram
  participant TabA
  participant SW as SharedWorker
  participant TabB

  TabA->>SW: put todos
  SW->>SW: IDB write
  SW-->>TabA: RPC response
  SW-->>TabB: change event
  Note over TabB: if subscribed to todos
```

`ClientRegistry` stores per-port subscriptions. `broadcastChange` posts `{ kind: 'change', collection, type, doc, id }` only to clients subscribed to that collection.

## RPC protocol

Requests (main → worker):

```typescript nocheck
{ requestId: string, type: 'connect' | 'get' | 'put' | ... , ...payload }
```

Responses (worker → main):

```typescript nocheck
{ kind: 'response', requestId, ok: true, data }
{ kind: 'response', requestId, ok: false, error: DbError }
```

Events (worker → main, no `requestId`):

```typescript nocheck
{ kind: 'change', collection, type, doc, id }
{ kind: 'syncStatus', status }
{ kind: 'sync:pull', requestId, cursor }  // to leader tab only
{ kind: 'sync:push', requestId, ops }
```

Leader tab replies:

```typescript nocheck
{ kind: 'sync:pull:result', requestId, changes, nextCursor }
{ kind: 'sync:push:result', requestId, applied, conflicts? }
```

Full types: `src/shared/protocol.ts`.

## IndexedDB layout

For schema `{ todos: { keyPath: 'id' } }`:

| Store | Purpose |
|-------|---------|
| `todos` | User collections |
| `_meta` | Sync cursor key-value |
| `sync_queue` | Pending `PendingOp` records |

## Schema versioning

On `connect` the engine opens the database at its current version and compares stores and indexes with the schema. If any are missing, it reopens at `version + 1` and creates them. Upgrades never delete stores. `computeSchemaVersion(schema)` is only a schema fingerprint.

`describeSchemaChange(previous, next)` classifies changes as identical / compatible / incompatible. Compatible upgrades are applied on `connect`; incompatible ones return `SchemaMismatch`.

## Leader election

On `connect` with `syncCapable: true` (set when `remote` adapter is provided):

1. First capable client becomes sync leader.
2. `RemoteSync` sends `sync:pull` / `sync:push` only to the leader port.
3. If the leader disconnects, the next `syncCapable` client is promoted. A closed or crashed tab is detected through a Web Lock it held; a tab that stops answering loses leadership after the 30 s delegate timeout.

A browser may restart the SharedWorker when the tab hosting it closes (WebKit does). The worker sends `hello` when a port attaches; a repeated `hello` makes the tab reconnect, resubscribe and restore the pause state.

Fetch-mode sync does not need a leader for HTTP, but still uses one less port for delegate compatibility when mixing modes is not supported.
