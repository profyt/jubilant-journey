# Когда выбирать worker-sync-db

Краткое сравнение с Dexie, `idb` и облачными сервисами синхронизации. worker-sync-db — небольшая библиотека под лицензией MIT с одной задачей: синхронизировать IndexedDB с вашим API.

## Берите worker-sync-db, если нужно почти всё из списка

1. **Offline SPA / PWA-данные** в IndexedDB с TypeScript-типами из схемы
2. **Синхронизация со своим API** (`pull` / `push` или REST URL): авторизация и протокол ваши, а надёжную упорядоченную очередь, повторы и загрузку изменений по курсору берёт на себя библиотека
3. **Одна синхронизация на все вкладки** и живые обновления в каждой из них
4. Опционально **React live queries** (`worker-sync-db/react`)

Смотрите [живое демо](https://profyt.github.io/jubilant-journey/) и [REST starter](https://profyt.github.io/jubilant-journey/starter/).

## Лучше Dexie (или похожее), если

- Достаточно **локального хранилища**, даже если открыто несколько вкладок: `liveQuery()` / `useLiveQuery` в Dexie видят изменения из других вкладок и worker начиная с версии 3.2
- Синхронизацией уже занимается **Dexie Cloud**, Firebase, Supabase Realtime или похожий сервис
- В первую очередь нужны **CRDT**, сложные запросы или зрелая экосистема плагинов

Сами по себе живые обновления между вкладками — не повод выбирать worker-sync-db вместо Dexie.

## Другие варианты

- **RxDB** — реактивная база со своей репликацией; хранилище на SharedWorker входит в платный плагин
- **TanStack DB** с офлайн-транзакциями

## Жёсткие ограничения (не выдумывайте фичи)

- **Только браузер** — инициализация в `useEffect` / client entry; без SSR `createDatabase`
- Передавайте `sharedWorkerUrl` / `dedicatedWorkerUrl` (или дефолты пакета) — не используйте голый `new URL('worker-sync-db/…', import.meta.url)` в приложении
- Один `dbName` во всех вкладках. Схемы могут временно различаться, если они совместимы (обновление только добавляет коллекции и индексы); изменённый `keyPath` или ключ индекса даёт `SchemaMismatch`
- SharedWorker есть в Chromium, Firefox и Safari 16+. В старых версиях Chrome для Android и некоторых WebView его нет: тогда у каждой вкладки свой dedicated worker, изменения по умолчанию передаются через BroadcastChannel (`crossTabFallback: 'auto'`), а Web Lock не даёт вкладкам синхронизироваться одновременно. Проверить режим можно через `getWorkerMode()` / `getCrossTabTransport()` / `getDiagnostics()`
- Soft-delete; **LWW** по `_updatedAt` / `_version` по умолчанию или своё слияние в `resolveConflict` (это не CRDT)

## Установка

```bash
npm install worker-sync-db
```

Дальше: [Быстрый старт](./getting-started) · [Свой бэкенд](./sync) · [Архитектура](./architecture)
