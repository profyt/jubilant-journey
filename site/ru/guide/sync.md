# Свой бэкенд (BYO sync)

worker-sync-db работает по модели **offline-first** с опциональной синхронизацией на ваш бэкенд.

1. `put` / `delete` сразу пишут в IndexedDB.
2. Если настроен `remote`, каждая мутация добавляется в `sync_queue` как `PendingOp` (без `remote` очередь не наполняется).
3. `syncNow()` (также планируется после записей) отправляет отложенные операции, затем забирает удалённые изменения.
4. Удалённые изменения применяются и **рассылаются** подписанным вкладкам как события `change`.

Если два устройства изменили один документ, по умолчанию побеждает последняя запись (`_updatedAt`, затем `_version`). Чтобы объединять правки, передайте [`resolveConflict`](/ru/guide/recipes#merge).

<SyncFlow lang="ru" />

## Delegate vs fetch

### Режим delegate (`RemoteSyncAdapter`)

Когда нужны своя авторизация, ретраи или не-REST протоколы. Функции выполняются на **leader-вкладке** (первая подключённая вкладка с `syncCapable: true`). Остальные вкладки получают только broadcast `SyncStatus`.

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
      console.warn('Конфликт push', conflict.opId, conflict.reason);
    } else {
      console.warn('LWW', conflict.outcome, conflict.collection, conflict.id);
    }
  },
});
```

### Режим fetch (`FetchSyncConfig`)

Для простых REST-эндпоинтов без своей клиентской логики. HTTP выполняется внутри SharedWorker через `fetch()`. Конфликты push и исходы pull LWW используют тот же хук `onConflict` (стратегия LWW по умолчанию не меняется).

```typescript
remote: {
  pullUrl: '/api/sync/pull',
  pushUrl: '/api/sync/push',
  headers: { Authorization: `Bearer ${token}` },
}
```

## Дополнительные возможности

Готовый код для каждой задачи есть в [рецептах](/ru/guide/recipes).

| Задача | Опция |
|--------|-------|
| Токен с ограниченным сроком | `remote.getHeaders({ unauthorized })`: вызывается перед каждым запросом и ещё раз после `401` |
| Чужие изменения сразу | `remote.eventsUrl` (server-sent events) или `subscribe(onChange)` в адаптере |
| Свои правила слияния | `resolveConflict({ local, remote })` возвращает `'local'`, `'remote'` или объединённый документ |
| Пачки, задержки, очистка | `syncOptions` |

Несколько неотправленных правок одного документа уходят как одна, последняя. Отключить: `syncOptions.coalesce: false`.

Полное руководство с примерами: [docs/sync.md](https://github.com/profyt/jubilant-journey/blob/main/docs/sync.md). Готовый сервер на Hono и Postgres: [examples/sync-server](https://github.com/profyt/jubilant-journey/tree/main/examples/sync-server). Проверить свой сервер: `npx worker-sync-db-conformance --help`.

## Контракт бэкенда

### Тело push-запроса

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

### Ответ push

```json
{
  "applied": ["opId-1", "opId-2"],
  "conflicts": [{ "opId": "opId-3", "reason": "version mismatch" }]
}
```

Применённые `opId` удаляются из локальной очереди. Опциональные `conflicts` в ответе push вызывают `onConflict` с `{ kind: 'push', ... }`. Pull LWW по уже существующему локальному документу также шлёт `{ kind: 'lww', outcome, local, remote, ... }` после решения LWW (для журнала; чтобы изменить исход, используйте `resolveConflict`).

### Ответ pull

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

`nextCursor` сохраняется в meta IndexedDB и отправляется при следующем pull.

## SyncStatus

```typescript
db.onSyncStatusChange((status) => {
  console.log(status.pending, status.nextSyncAt, status.paused, status.lastError);
});

await db.pauseSync();
await db.resumeSync();
await db.syncNow(); // работает и при pause
```

| Поле | Значение |
|------|----------|
| `pending` | Операции в очереди sync |
| `failed` | Ops с `failedReason` после push-конфликта |
| `lastSyncAt` | Время последней успешной синхронизации |
| `lastError` | Последнее сообщение об ошибке или `null` |
| `nextSyncAt` | Следующий auto-sync (debounce/backoff) или `null` |
| `online` | `navigator.onLine` в worker |
| `paused` | Пользователь поставил автоматический sync на паузу |

## Сервер демо

[Живое демо](https://profyt.github.io/jubilant-journey/) показывает два устройства и небольшой имитированный сервер: [`demoServer.ts`](https://github.com/profyt/jubilant-journey/blob/main/examples/vite-react-todos/src/sync/demoServer.ts).
