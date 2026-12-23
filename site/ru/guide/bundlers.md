# Установка и бандлеры

У `worker-sync-db` четыре точки входа. Бандлер должен вынести worker-скрипты в **отдельные файлы**.

| Export | Назначение |
|--------|------------|
| `worker-sync-db` | Клиентское ядро (`createDatabase`, хелперы схемы) |
| `worker-sync-db/react` | Опциональные React-хуки |
| `worker-sync-db/shared-worker` | Entry SharedWorker |
| `worker-sync-db/dedicated-worker` | Fallback DedicatedWorker |

## Установка

```bash
npm install worker-sync-db
```

```typescript
import {
  createDatabase,
  sharedWorkerUrl,
  dedicatedWorkerUrl,
} from 'worker-sync-db';

const db = await createDatabase({
  schema,
  dbName: 'my-app',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
  mode: 'auto',
});
```

`sharedWorkerUrl` и `dedicatedWorkerUrl` — объекты `URL`, собранные через `new URL('./shared-worker/entry.js', import.meta.url)` **внутри пакета**. Бандлеры (Vite, Webpack 5) распознают этот паттерн в `node_modules` и эмитят worker-чанки.

Бандлы worker **включают `idb` внутрь**, поэтому они самодостаточны.

Оба параметра можно опустить — `createDatabase` берёт эти экспорты по умолчанию.

::: warning Не используйте bare package paths в `new URL`
Не пишите `new URL('worker-sync-db/shared-worker', import.meta.url)` в коде приложения — алиасы там не применяются и часто приводят к `Port closed`. Предпочитайте `sharedWorkerUrl` / `dedicatedWorkerUrl`.
:::

## Vite — явный импорт `?url`

```typescript
import sharedWorkerUrl from 'worker-sync-db/shared-worker?url';
import dedicatedWorkerUrl from 'worker-sync-db/dedicated-worker?url';
```

Полезно, если сборка не отслеживает `new URL` внутри зависимостей.

## Локальный монорепозиторий / зависимость `file:`

При подключении библиотеки из этого репозитория:

```json
"worker-sync-db": "file:../.."
```

Сначала соберите библиотеку (`npm run build` в корне репозитория), затем укажите URL на `dist` или resolve-алиасы, как в [examples/vite-react-todos](https://github.com/profyt/jubilant-journey/tree/main/examples/vite-react-todos).

## Webpack 5

Передайте `sharedWorkerUrl` и `dedicatedWorkerUrl` или не указывайте ничего. Пакет создаёт их через `new URL(..., import.meta.url)`, а Webpack 5 распознаёт такую запись и добавляет файлы в сборку.

## Только dedicated worker

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  mode: 'dedicated',
  dedicatedWorker: dedicatedWorkerUrl,
});
```

У каждой вкладки свой worker. Изменения по умолчанию доходят до других вкладок через `BroadcastChannel` (`crossTabFallback: 'auto'`), а Web Lock не даёт вкладкам синхронизироваться одновременно. По возможности оставляйте `mode: 'auto'`: тогда там, где браузер это поддерживает, у вкладок будет один общий worker.

## Чеклист

- [ ] Передан URL `sharedWorker` (или используется экспорт по умолчанию)
- [ ] Передан URL `dedicatedWorker` при `mode: 'auto'`
- [ ] Библиотека собрана перед потреблением через `file:`
- [ ] Один `dbName` во всех вкладках; схема под ним только дополняется
