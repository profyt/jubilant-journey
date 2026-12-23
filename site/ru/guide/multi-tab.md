# Несколько вкладок

worker-sync-db обновляет все открытые вкладки одного origin через **SharedWorker**, имя которого задаётся `dbName`. Он же синхронизирует данные с сервером — один раз за все вкладки.

## Как это работает

1. Каждая вкладка вызывает `createDatabase` с одним и тем же `dbName`.
2. Вкладки подключаются к одному SharedWorker (если браузер его поддерживает).
3. Локальные `put` / `delete` пишут в IndexedDB внутри worker.
4. Worker рассылает события `change` портам, которые вызвали `subscribe` на эту коллекцию.

```typescript
const unsub = db.subscribe('todos', (event) => {
  if (event.type === 'put') {
    // refresh UI with event.doc
  }
});
```

React: [`useQuery`](/ru/guide/react) подписывается за вас; [`useSubscribe`](/ru/guide/react) отдаёт сырой поток событий.

## Требования

| Требование | Зачем |
|------------|-------|
| Один `dbName` | Scope SharedWorker + имя IndexedDB |
| Совместимая `schema` | Добавленные коллекции и индексы не мешают; изменённый `keyPath` или ключ индекса даёт `SchemaMismatch` |
| Один origin | Браузер изолирует worker и хранилище по origin |
| Активный `subscribe` на вкладке | Изменения получают только подписанные вкладки |
| `crossTabFallback` не равен `'none'` | Без SharedWorker вкладки обмениваются изменениями через BroadcastChannel |

## Поддержка браузеров

- **SharedWorker** есть в Chromium, Firefox и Safari 16+ (macOS и iOS).
- **В старых версиях Chrome для Android и некоторых WebView** его нет. При `mode: 'auto'` каждая вкладка получает свой dedicated worker, а изменения по умолчанию передаются через `BroadcastChannel` (`crossTabFallback: 'auto'`). Web Lock не даёт этим вкладкам синхронизироваться одновременно.

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  mode: 'auto',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
});
```

## Попробуйте

1. Откройте [живое демо](https://profyt.github.io/jubilant-journey/).
2. Дублируйте вкладку.
3. Добавьте или переключите todo — вторая вкладка обновится сразу.

## Если что-то не работает

Если изменения не появляются в другой вкладке, см. [Устранение проблем](/ru/guide/troubleshooting#изменения-не-появляются-в-другой-вкладке). Архитектура: [Архитектура](/ru/guide/architecture).
