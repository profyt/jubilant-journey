# Рецепты

Готовый код для частых задач. `remote`, `resolveConflict` и `syncOptions` — это параметры `createDatabase`.

## Объединять правки двух устройств {#merge}

Два человека правят один документ, и один из них без сети. По умолчанию более поздняя запись заменяет документ целиком. Чтобы сохранить обе правки, храните время последней правки каждого поля и объединяйте по полям:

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

Время записывайте вместе с полем: `db.put('tasks', { ...task, title, titleAt: Date.now() })`. Объединённый документ сохраняется локально и отправляется на сервер.

Посмотреть вживую: [демо](https://profyt.github.io/jubilant-journey/), кнопка «Показать».

## Вход с истекающим токеном {#token}

`headers` задаются один раз при открытии базы. Для короткоживущих токенов используйте `getHeaders`. Функция вызывается перед каждым запросом. После ответа `401` она вызывается ещё раз с `unauthorized: true`, и запрос повторяется.

```typescript
remote: {
  pushUrl: '/api/sync/push',
  pullUrl: '/api/sync/pull',
  getHeaders: async ({ unauthorized }) => ({
    Authorization: `Bearer ${await getAccessToken({ refresh: unauthorized })}`,
  }),
},
```

`getAccessToken` — ваша функция.

## Сразу получать изменения с других устройств {#live}

Без сигнала они приходят при следующей синхронизации. Если сервер умеет отправлять server-sent events, добавьте один адрес:

```typescript
remote: {
  pushUrl: '/api/sync/push',
  pullUrl: '/api/sync/pull',
  eventsUrl: '/api/sync/events',
},
```

Событие только сообщает, что что-то изменилось, а данные по-прежнему приходят через `pull`. Для WebSocket напишите адаптер с `subscribe`:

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

Одно соединение обслуживает все вкладки. При WebSocket за переподключение отвечает ваш код, а `eventsUrl` переподключается сам.

## Показать, что ещё не отправлено {#unsent}

```tsx
import { useSyncStatus } from 'worker-sync-db/react';

export function SyncBadge() {
  const status = useSyncStatus();
  if (!status) return null;
  if (!status.online) return <span>Нет сети, ждут отправки: {status.pending}</span>;
  if (status.pending > 0) return <span>Отправляется: {status.pending}</span>;
  return <span>Синхронизировано</span>;
}
```

Чтобы пометить отдельные документы, возьмите их `id` из очереди:

```typescript
const unsent = new Set((await db.getPendingOps()).map((op) => op.doc.id));
```

## Изменить схему в новой версии {#schema}

Добавляйте коллекции и индексы и оставляйте прежний `dbName`. База обновится при открытии. Вкладки со старой версией продолжат работать.

```typescript
import { defineCollection, defineSchema } from 'worker-sync-db';

type Todo = { id: string; title: string; status: string; dueAt?: number };

export const schema = defineSchema({
  todos: defineCollection<Todo>({
    keyPath: 'id',
    indexes: { byStatus: 'status', byDueAt: 'dueAt' }, // новый индекс
  }),
  tags: defineCollection<{ id: string; name: string }>({ keyPath: 'id' }), // новая коллекция
});
```

Поменять `keyPath` или поле существующего индекса на месте нельзя: база не откроется с ошибкой `SchemaMismatch`. Заведите индекс с новым именем или новый `dbName` и перенесите данные. Проверка для ваших тестов:

```typescript
import { describeSchemaChange } from 'worker-sync-db';

const released = { todos: { keyPath: 'id', indexes: { byStatus: 'status' } } };
const next = {
  todos: { keyPath: 'id', indexes: { byStatus: 'status', byDueAt: 'dueAt' } },
};
const { kind, detail } = describeSchemaChange(released, next);
if (kind === 'incompatible') throw new Error(detail);
```

## Начать с готового сервера {#server}

В репозитории есть небольшой сервер на Hono и Postgres. Нужны Node 22.12+ и Docker:

```bash
git clone https://github.com/profyt/jubilant-journey
cd jubilant-journey/examples/sync-server
npm install
cp .env.example .env     # затем впишите пароль и SYNC_TOKENS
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

Как подключить свою авторизацию, описано в его [README](https://github.com/profyt/jubilant-journey/blob/main/examples/sync-server/README.md). Если сервер у вас уже есть, проверьте, что он соблюдает протокол. Проверка записывает тестовые документы, поэтому запускайте её на сервере для разработки:

```bash
npx worker-sync-db-conformance \
  --push https://dev.example.com/sync/push \
  --pull https://dev.example.com/sync/pull \
  --header "Authorization: Bearer $TOKEN"
```

## Откатить изменение, если запрос не удался {#undo}

Для приложений, которые сами отправляют записи, без `remote`. Документ появляется сразу и откатывается, если функция выбросила ошибку:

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

## Попросить браузер не удалять данные {#persist}

Когда на диске мало места, браузер может очистить хранилище сайта. Неотправленные правки есть только на этом устройстве, поэтому запросите постоянное хранилище, например после входа:

```typescript
import { requestPersistentStorage } from 'worker-sync-db';

const granted = await requestPersistentStorage();
```

Браузер может отказать, приложение при этом продолжит работать.
