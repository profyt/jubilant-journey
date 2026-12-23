# React hooks (`worker-sync-db/react`)

Optional peer: **React 18+**. The core package works without React.

```bash
npm install worker-sync-db react
```

```typescript
import { createDatabase } from 'worker-sync-db';
import {
  DatabaseProvider,
  useQuery,
  useLiveQuery,
  useSubscribe,
  useSyncStatus,
  useDatabase,
} from 'worker-sync-db/react';
```

## `DatabaseProvider`

Holds a `DatabaseClient` so hooks can omit the `db` argument.

```tsx
import { useEffect, useState, type ReactNode } from 'react';
import { createDatabase, type DatabaseClient } from 'worker-sync-db';
import { DatabaseProvider } from 'worker-sync-db/react';
import { schema } from './schema';

export function AppDatabase({ children }: { children: ReactNode }) {
  const [db, setDb] = useState<DatabaseClient<typeof schema> | null>(null);

  useEffect(() => {
    let closed = false;
    let client: DatabaseClient<typeof schema> | undefined;
    void createDatabase({ schema, dbName: 'app' }).then((opened) => {
      if (closed) return opened.close();
      client = opened;
      setDb(opened);
    });
    return () => {
      closed = true;
      client?.close();
    };
  }, []);

  return <DatabaseProvider db={db}>{children}</DatabaseProvider>;
}
```

## `useQuery` / `useLiveQuery`

Live list: runs `db.query` and refreshes on collection `subscribe` events.
`useLiveQuery` is the same function (Dexie-style alias).

```tsx
const db = useDatabase<typeof schema>(); // or your own `db`
const { data, loading, error, refetch } = useQuery(db, 'todos', {
  index: 'byStatus',
  range: { lower: 'open', upper: 'open' },
});
```

```tsx
// via provider — client-side filter/sort after IDB
const { data } = useLiveQuery('todos', {
  filter: (d) => d.status === 'open',
  orderBy: { field: 'title', direction: 'asc' },
  limit: 20,
});
```

Pass a `db` typed with your schema to get typed fields. Without `db` the hook takes the database from the provider, and fields are `unknown`.

Options extend `QueryOptions` with `enabled?: boolean`.

| Option | Where | Notes |
|--------|-------|-------|
| `index` / `range` | IndexedDB | Uses schema indexes |
| `includeDeleted` | IndexedDB | Soft-deleted rows |
| `filter` / `orderBy` | Client | After IDB; not sent to the worker |
| `limit` | IDB, or after filter/sort | When `filter`/`orderBy` set, limit applies **after** them |

## `useSubscribe`

Raw change stream (listener kept in a ref — inline functions are fine).

```tsx
useSubscribe(db, 'todos', (event) => {
  console.log(event.type, event.id);
});

useSubscribe('todos', (event) => console.log(event), {
  field: 'status',
  value: 'open',
});
```

## `useSyncStatus`

```tsx
const status = useSyncStatus(); // or useSyncStatus(db)
// { pending, lastSyncAt, lastError, online, nextSyncAt, paused? }
```

## `useDatabase`

Returns the client from context (`null` while opening).
