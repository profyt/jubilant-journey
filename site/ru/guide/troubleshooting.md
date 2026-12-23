# Устранение проблем

## `SchemaMismatch`

**Причина:** в схеме для того же `dbName` изменился `keyPath` коллекции или ключ существующего индекса. Добавление и удаление коллекций и новые индексы совместимы и этой ошибки не вызывают.

**Что сделать:**

- По возможности только дополняйте схему: вкладки со старой и новой версией могут работать одновременно.
- Если меняется `keyPath` или ключ индекса, возьмите новый `dbName`.
- В разработке очищайте IndexedDB в DevTools.

## Изменения не появляются в другой вкладке {#other-tab}

**Чеклист:**

1. `db.getCrossTabTransport()` возвращает не `'none'` (так бывает в dedicated-режиме с `crossTabFallback: 'none'`).
2. Вторая вкладка вызвала `db.subscribe('collection', listener)`.
3. Один и тот же `dbName` и origin.
4. В режиме `shared` SharedWorker ещё работает (DevTools → Application → Shared workers).

## `SharedWorker is not supported`

SharedWorker есть в Chromium, Firefox и Safari начиная с версии 16. Его нет в старых версиях Chrome для Android и в некоторых WebView.

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  mode: 'auto', // falls back to dedicated
  dedicatedWorker: dedicatedWorkerUrl,
});
```

В этом режиме у каждой вкладки свой worker. Изменения всё равно доходят до других вкладок через `BroadcastChannel` (по умолчанию `crossTabFallback: 'auto'`), а Web Lock не даёт вкладкам синхронизироваться одновременно.

## `Port closed` или worker не загрузился

**Причина:** скрипт SharedWorker вернул 404 или не распарсился. Часто из‑за:

```typescript
// Wrong in Vite apps — alias is not applied to new URL(...)
new URL('worker-sync-db/shared-worker', import.meta.url)
```

**Исправление:**

```typescript
import { createDatabase, sharedWorkerUrl, dedicatedWorkerUrl } from 'worker-sync-db';

await createDatabase({
  schema,
  dbName: 'my-app',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
});
// or omit both — they are the defaults
```

- Соберите библиотеку: `npm run build` в корне пакета (нужно для линка `file:../..`).
- См. [Установка и бандлеры](/ru/guide/bundlers).

## `createDatabase requires a browser environment`

Вызов во время SSR или в Node-тестах без `window`. Инициализируйте только в `useEffect` / клиентском entry.

## Sync не завершается / `pending` остаётся высоким

1. Проверьте `status.lastError` через `getSyncStatus()`.
2. Убедитесь, что leader-вкладка открыта (режим delegate).
3. Подтвердите, что push возвращает `applied` opId, совпадающие с очередью.
4. Сеть офлайн: `status.online === false` до события `online`.

## IndexedDB `QuotaExceededError`

Часто в приватном режиме Safari или при заполненном диске. Ловите ошибки хранилища и предупреждайте пользователей; уменьшайте объём данных.

## Диагностика

1. Проверьте `await db.getDiagnostics()` (режим worker, транспорт, `queueDepth`, `lastError`) или `getSyncStatus()`.
2. Для push-конфликтов: `getPendingOps()` (смотрите `failedReason`), затем `discardFailedOps()` и `syncNow()`.

## DevTools

| Инструмент | Где смотреть |
|------------|--------------|
| Консоль SharedWorker | Application → Shared workers → ваш `dbName` |
| IndexedDB | Application → IndexedDB → `dbName` |
| Отложенные sync ops | object store `sync_queue` |

## Таймауты (`DbError: Timeout`)

Таймаут RPC по умолчанию — 30 секунд. Большие pull-пейлоады или заблокированный main thread на leader-вкладке могут задерживать ответы delegate. Держите `pull`/`push` адаптера быстрыми.
