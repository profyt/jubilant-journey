# When to choose worker-sync-db

Short decision guide vs Dexie / `idb` / hosted sync products. worker-sync-db is a small MIT library with one job: keeping IndexedDB in sync with an API you run.

## Prefer worker-sync-db when you need most of

1. **Offline-capable SPA / PWA data** in IndexedDB with TypeScript schema types
2. **Sync with your own API** (`pull` / `push` or REST URLs) — your auth and protocol; the library handles the durable ordered queue, retries and cursor pulls
3. **One sync runner for all tabs**, with live updates in each of them
4. Optional **React live queries** (`worker-sync-db/react`)

See the [live demo](https://profyt.github.io/jubilant-journey/) and [REST starter](https://profyt.github.io/jubilant-journey/starter/).

## Prefer Dexie (or similar) when

- **Local storage** is enough, even with several tabs open: Dexie `liveQuery()` / `useLiveQuery` pick up changes from other tabs and workers since 3.2
- You already use **Dexie Cloud**, Firebase, Supabase realtime, etc. as the sync plane
- You need **CRDTs**, rich queries, or a mature plugin ecosystem first

Multi-tab live updates alone are not a reason to choose worker-sync-db over Dexie.

## Other alternatives

- **RxDB** — a reactive database with its own replication; its SharedWorker storage is a paid plugin
- **TanStack DB** with offline transactions

## Hard constraints (do not invent features)

- **Browser-only** — initialize behind `useEffect` / client entry; no SSR `createDatabase`
- Pass `sharedWorkerUrl` / `dedicatedWorkerUrl` (or package defaults) — do not use bare `new URL('worker-sync-db/…', import.meta.url)` in apps
- Same `dbName` on every tab. Tabs may briefly run different compatible schemas (upgrades only add stores and indexes); a changed key path gives `SchemaMismatch`
- SharedWorker: Chromium, Firefox, Safari 16+. Older Chrome for Android versions and some WebViews lack it → dedicated worker per tab; default `crossTabFallback: 'auto'` relays live changes over BroadcastChannel, and a Web Lock keeps sync runs from overlapping across tabs. Check `getWorkerMode()` / `getCrossTabTransport()` / `getDiagnostics()`
- Soft deletes; **LWW** on `_updatedAt` / `_version` by default, or your own merge in `resolveConflict` (not a CRDT)

## Install

```bash
npm install worker-sync-db
```

Next: [Getting started](./getting-started) · [Remote / BYO sync](./sync) · [Architecture](./architecture)
