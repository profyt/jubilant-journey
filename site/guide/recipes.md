# Recipes

Working code for common tasks. `remote`, `resolveConflict` and `syncOptions` are options of `createDatabase`.

## Merge edits instead of last write wins {#merge}

Two people edit one document while one of them is offline. By default the later write replaces the whole document. To keep both edits, store the time of each field's last edit and merge field by field:

```typescript
resolveConflict: ({ local, remote }) => {
  if (remote._deleted) return 'remote';
  if (local._deleted) return 'local';
  const merged = { ...remote };
  for (const field of ['title', 'done']) {
    const editedAt = `${field}At`; // titleAt, doneAt
    if (Number(local[editedAt]) > Number(remote[editedAt])) {
      merged[field] = local[field];
      merged[editedAt] = local[editedAt];
    }
  }
  return merged;
},
```

Set the time together with the field: `db.put('tasks', { ...task, title, titleAt: Date.now() })`. The merged document is saved here and sent to the server.

See it in the [live demo](https://profyt.github.io/jubilant-journey/): press “Show me”.

## Sign in with an expiring token {#token}

`headers` are fixed when the database opens. For short-lived tokens use `getHeaders`. It runs before every request. After a `401` it runs once more with `unauthorized: true`, and the request is repeated.

```typescript
remote: {
  pushUrl: '/api/sync/push',
  pullUrl: '/api/sync/pull',
  getHeaders: async ({ unauthorized }) => ({
    Authorization: `Bearer ${await getAccessToken({ refresh: unauthorized })}`,
  }),
},
```

`getAccessToken` is your own function.

## Get other devices' changes right away {#live}

Without a signal, they arrive with the next sync. If your server can send server-sent events, add one URL:

```typescript
remote: {
  pushUrl: '/api/sync/push',
  pullUrl: '/api/sync/pull',
  eventsUrl: '/api/sync/events',
},
```

An event only says that something changed; the data still comes from `pull`. For WebSocket, write an adapter with `subscribe`:

```typescript
import type { RemoteSyncAdapter } from 'worker-sync-db';

export const remote: RemoteSyncAdapter = {
  async pull(cursor) {
    const res = await fetch(`/api/sync/pull?cursor=${cursor ?? ''}`);
    if (!res.ok) throw new Error(`Pull failed: ${res.status}`);
    return res.json();
  },
  async push(ops) {
    const res = await fetch('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ops }),
    });
    if (!res.ok) throw new Error(`Push failed: ${res.status}`);
    return res.json();
  },
  subscribe(onChange) {
    const socket = new WebSocket('wss://api.example.com/changes');
    socket.onmessage = () => onChange();
    return () => socket.close();
  },
};
```

One connection serves all tabs. With WebSocket, reconnecting is up to your code; `eventsUrl` reconnects by itself.

## Show what is not sent yet {#unsent}

```tsx
import { useSyncStatus } from 'worker-sync-db/react';

export function SyncBadge() {
  const status = useSyncStatus();
  if (!status) return null;
  if (!status.online) return <span>Offline, waiting: {status.pending}</span>;
  if (status.pending > 0) return <span>Sending: {status.pending}</span>;
  return <span>Synced</span>;
}
```

To mark single documents, take their ids from the queue:

```typescript
const unsent = new Set((await db.getPendingOps()).map((op) => op.doc.id));
```

## Change the schema in a new release {#schema}

Add collections and indexes and keep the same `dbName`. The database is upgraded when it opens. Tabs with the previous version keep working.

```typescript
import { defineCollection, defineSchema } from 'worker-sync-db';

type Todo = { id: string; title: string; status: string; dueAt?: number };

export const schema = defineSchema({
  todos: defineCollection<Todo>({
    keyPath: 'id',
    indexes: { byStatus: 'status', byDueAt: 'dueAt' }, // new index
  }),
  tags: defineCollection<{ id: string; name: string }>({ keyPath: 'id' }), // new collection
});
```

Changing a `keyPath` or the field of an index is not possible in place: opening fails with `SchemaMismatch`. Use a new index name, or a new `dbName` and copy the data. A check for your tests:

```typescript
import { describeSchemaChange } from 'worker-sync-db';

const released = { todos: { keyPath: 'id', indexes: { byStatus: 'status' } } };
const next = {
  todos: { keyPath: 'id', indexes: { byStatus: 'status', byDueAt: 'dueAt' } },
};
const { kind, detail } = describeSchemaChange(released, next);
if (kind === 'incompatible') throw new Error(detail);
```

## Start with a ready server {#server}

The repository has a small server on Hono and Postgres. It needs Node 22.12+ and Docker:

```bash
git clone https://github.com/profyt/jubilant-journey
cd jubilant-journey/examples/sync-server
npm install
cp .env.example .env     # then fill in the password and SYNC_TOKENS
docker compose up -d --wait
npm start                # http://localhost:8787
```

```typescript
remote: {
  pushUrl: 'http://localhost:8787/sync/push',
  pullUrl: 'http://localhost:8787/sync/pull',
  eventsUrl: 'http://localhost:8787/sync/events',
  headers: { Authorization: `Bearer ${token}` },
},
```

Its [README](https://github.com/profyt/jubilant-journey/blob/main/examples/sync-server/README.md) explains how to plug in your own authentication. If you already have a server, check that it follows the protocol. The check writes test documents, so use a development server:

```bash
npx worker-sync-db-conformance \
  --push https://dev.example.com/sync/push \
  --pull https://dev.example.com/sync/pull \
  --header "Authorization: Bearer $TOKEN"
```

## Undo a change when your request fails {#undo}

For apps that send writes themselves, without `remote`. The document appears at once and is rolled back if the function throws:

```typescript
import { withOptimisticPut } from 'worker-sync-db';

await withOptimisticPut(
  db,
  'todos',
  { id: crypto.randomUUID(), title: 'Milk', status: 'open' },
  async (saved) => {
    const res = await fetch('/api/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(saved),
    });
    if (!res.ok) throw new Error('Not saved');
  },
);
```

## Ask the browser to keep the data {#persist}

A browser may clear the storage of sites when the disk is full. Unsent edits exist only on this device, so ask for persistent storage, for example after sign-in:

```typescript
import { requestPersistentStorage } from 'worker-sync-db';

const granted = await requestPersistentStorage();
```

The browser may refuse; the app keeps working.
