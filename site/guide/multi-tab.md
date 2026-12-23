# Multi-tab

worker-sync-db keeps every open tab on the same origin up to date through a **SharedWorker** named by your `dbName`. The same worker runs remote sync once for all tabs.

## How it works

1. Each tab calls `createDatabase` with the same `dbName`.
2. Tabs connect to one SharedWorker (when the browser supports it).
3. Local `put` / `delete` write to IndexedDB in the worker.
4. The worker broadcasts `change` events to ports that called `subscribe` on that collection.

```typescript
const unsub = db.subscribe('todos', (event) => {
  if (event.type === 'put') {
    // refresh UI with event.doc
  }
});
```

React: [`useQuery`](/guide/react) subscribes for you; [`useSubscribe`](/guide/react) exposes the raw stream.

## Requirements

| Requirement | Why |
|-------------|-----|
| Same `dbName` | SharedWorker scope + IndexedDB name |
| Compatible `schema` | Additive differences are fine; a changed key path gives `SchemaMismatch` |
| Same origin | Browser isolation of workers and storage |
| Active `subscribe` per tab | Changes go only to subscribed tabs |
| `crossTabFallback` not `'none'` | Without SharedWorker, tabs exchange changes over BroadcastChannel |

## Browser support

- **SharedWorker** — Chromium, Firefox and Safari 16+ (macOS and iOS).
- **Older Chrome for Android versions and some WebViews** — no SharedWorker. With `mode: 'auto'`, each tab gets a dedicated worker, and live changes are relayed over `BroadcastChannel` by default (`crossTabFallback: 'auto'`). A Web Lock serializes sync runs across those tabs.

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  mode: 'auto',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
});
```

## Try it

1. Open the [live demo](https://profyt.github.io/jubilant-journey/).
2. Duplicate the tab.
3. Add or toggle a todo — the other tab updates immediately.

## Troubleshooting

If changes do not appear in another tab, see [Troubleshooting](/guide/troubleshooting#changes-not-appearing-in-another-tab). Architecture detail: [Architecture](/guide/architecture).
