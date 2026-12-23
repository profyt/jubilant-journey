# React-хуки

Опциональный peer: **React 18+**. Ядро пакета работает без React.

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

Импортируйте из **`worker-sync-db/react`**, а не из корня пакета.

## `DatabaseProvider`

Хранит `DatabaseClient`, чтобы хуки могли не передавать аргумент `db`.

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

Инициализируйте только на клиенте (`useEffect`) — `createDatabase` нужен `window`.

## `useQuery`

Живой список: вызывает `db.query` и обновляется по событиям `subscribe` коллекции.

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

Передавайте `db` с типом схемы, чтобы поля документов были типизированы. Без `db` хук берёт базу из провайдера, но поля имеют тип `unknown`.

Опции расширяют `QueryOptions` полем `enabled?: boolean`.

## `useSubscribe`

Сырой поток изменений (listener хранится в ref — inline-функции допустимы).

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

Возвращает клиент из контекста (`null`, пока база открывается).

## Полный пример

См. [Примеры на React](/ru/examples/react) и исходники [живого демо](https://profyt.github.io/jubilant-journey/) в `examples/vite-react-todos`.
