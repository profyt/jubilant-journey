# React hooks

Optional peer: **React 18+**. The core package works without React.

```bash
npm install worker-sync-db react
```

```typescript
import { createDatabase } from 'worker-sync-db';
import {
  DatabaseProvider,
  useQuery,
  useSubscribe,
  useSyncStatus,
  useDatabase,
} from 'worker-sync-db/react';
```

Import from **`worker-sync-db/react`** — not the package root.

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

Initialize only on the client (`useEffect`) — `createDatabase` needs `window`.

## `useQuery`

Live list: runs `db.query` and refreshes on collection `subscribe` events.

```tsx
const db = useDatabase<typeof schema>(); // or your own `db`
const { data, loading, error, refetch } = useQuery(db, 'todos', {
  index: 'byStatus',
  range: { lower: 'open', upper: 'open' },
});
```

```tsx
// via provider
const { data } = useQuery('todos');
```

Pass a `db` typed with your schema to get typed fields. Without `db` the hook takes the database from the provider, and fields are `unknown`.

Options extend `QueryOptions` with `enabled?: boolean`.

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
// { pending, lastSyncAt, lastError, online }
```

## `useDatabase`

Returns the client from context (`null` while opening).

## Full example

See [React examples](/examples/react) and the [live demo](https://profyt.github.io/jubilant-journey/) source under `examples/vite-react-todos`.
