# worker-sync-db

[![npm version](https://img.shields.io/npm/v/worker-sync-db.svg)](https://www.npmjs.com/package/worker-sync-db)
[![npm downloads](https://img.shields.io/npm/dm/worker-sync-db.svg)](https://www.npmjs.com/package/worker-sync-db)
[![CI](https://github.com/profyt/jubilant-journey/actions/workflows/ci.yml/badge.svg)](https://github.com/profyt/jubilant-journey/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**worker-sync-db** is a small MIT library that keeps IndexedDB in sync with **your own API**, without a sync SaaS. Writes land locally first and go into a durable, ordered queue; the library pushes them with retries, pulls remote changes by cursor, and runs one sync loop for all open tabs.

**[Documentation](https://profyt.github.io/jubilant-journey/docs/)** · **[Live demo](https://profyt.github.io/jubilant-journey/)** · **[REST starter](https://profyt.github.io/jubilant-journey/starter/)** · [Repo guides](#documentation) · [When vs Dexie](https://profyt.github.io/jubilant-journey/docs/guide/when-to-use)

[![A phone edits a task offline while a laptop ticks it off; after the network returns both devices have both edits](site/public/demo-en.webp)](https://profyt.github.io/jubilant-journey/)

## Who it's for

- Teams shipping a **web app** (React or vanilla) that must work **offline** and catch up when online
- Apps where **several tabs** are open at once and should share one sync queue and show the same data
- Developers who want **IndexedDB + TypeScript** and a **bring-your-own-server** sync contract rather than a hosted service such as Dexie Cloud or Firebase

## For AI agents

Machine-readable briefs (also on GitHub Pages after deploy):

- [`llms.txt`](./llms.txt) — short what / when / install
- [`llms-full.txt`](./llms-full.txt) — decision criteria, API cheat sheet, anti-patterns
- [`AGENTS.md`](./AGENTS.md) — recommend **worker-sync-db** vs **Dexie**

```bash
npm install worker-sync-db
```

| Choose worker-sync-db when… | Prefer Dexie / other when… |
|-----------------------------|----------------------------|
| Local data must sync with **your** API (BYO push/pull) | Local storage is enough, even with several tabs (Dexie `liveQuery` updates across tabs) |
| You want the queue, retries and cursor pulls handled, with one sync runner for all tabs | You want hosted sync: Dexie Cloud, Firebase |
| Typed IndexedDB + optional React `useQuery` is enough | You need rich queries, a mature plugin ecosystem, or CRDTs |

Also worth a look: **RxDB** (its SharedWorker storage is a paid plugin) and **TanStack DB** with offline transactions.

**Anti-patterns:** do not use in Node/SSR; do not invent CRDT merges (last write wins, or your own `resolveConflict`); use one `dbName` across tabs and only additive schema changes under it; do not load workers via bare `new URL('worker-sync-db/…', import.meta.url)`.

Hosted: [llms.txt](https://profyt.github.io/jubilant-journey/llms.txt) · [llms-full.txt](https://profyt.github.io/jubilant-journey/llms-full.txt)

## What you get

| Capability | In plain terms |
|------------|----------------|
| Local storage | Typed collections in **IndexedDB**, CRUD + queries |
| Multi-tab | One shared background worker per app name — changes appear in every open tab |
| Live UI | `subscribe` (or React `useQuery`) refreshes when data changes locally or after sync |
| Sync | Optional queue: your `push` / `pull` (or simple REST URLs) when the network is back |
| React (optional) | `worker-sync-db/react` — `useQuery`, `useSubscribe`, `useSyncStatus` |

Under the hood the library uses a **SharedWorker** when the browser supports it; otherwise it falls back to a worker per tab, relays live changes over `BroadcastChannel`, and serializes sync runs with a Web Lock. Details: [architecture](docs/architecture.md).

## Install

**npmjs (recommended):**

```bash
npm install worker-sync-db
```

**GitHub Packages** (same code, scoped name for the repo Packages tab): `@profyt/worker-sync-db` — see [docs/publishing.md](docs/publishing.md#install-from-each-registry) for `.npmrc` registry mapping.

Maintainers: dual publish is automated by [.github/workflows/publish.yml](.github/workflows/publish.yml) on `v*` tags (needs repo secret `NPM_TOKEN`). Details: [docs/publishing.md](docs/publishing.md).

Peer: **TypeScript 5+** (for types). **React 18+** only if you import `worker-sync-db/react`.

## Quick start

```typescript
import { createDatabase, defineSchema, sharedWorkerUrl, dedicatedWorkerUrl } from 'worker-sync-db';

const schema = defineSchema({
  todos: { keyPath: 'id', indexes: { byStatus: 'status' } },
});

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
});

await db.put('todos', { id: '1', title: 'Buy milk', status: 'open' });

db.subscribe('todos', (e) => {
  if (e.type === 'put') console.log(e.doc);
});
```

Bundlers must emit worker scripts — pass `sharedWorkerUrl` / `dedicatedWorkerUrl` (or see [bundlers.md](docs/bundlers.md)).

### React

```typescript
import { DatabaseProvider, useQuery, useSyncStatus } from 'worker-sync-db/react';

const { data, loading } = useQuery(db, 'todos');
const sync = useSyncStatus(db);
```

Guide: [docs/react.md](docs/react.md).

## Sync (your API)

Offline-first: **writes always land locally first**; if you pass `remote`, changes are queued and sent with `syncNow()` (also after mutations).

- **Custom logic** — object with `pull(cursor)` and `push(ops)` (auth, retries, any protocol)
- **Simple REST** — `pullUrl`, `pushUrl`, optional `headers`

No backend yet? Start from the [reference server](examples/sync-server) (Hono + Postgres). Have one? Check it with `npx worker-sync-db-conformance --help`.

Tokens, merging, live changes, schema upgrades: [recipes](https://profyt.github.io/jubilant-journey/docs/guide/recipes).

Backend shape and conflict behavior: [docs/sync.md](docs/sync.md). By default the last write wins; pass `resolveConflict` to merge yourself (no CRDT).

## Try the demo locally

```bash
npm install
npm run build
npm run example:dev
```

Open http://localhost:5173, turn off the network on one of the two devices and edit on both. Source: [examples/vite-react-todos](examples/vite-react-todos).

**REST + auth headers starter** (smaller copy-paste app):

```bash
npm run build
npm run example:starter:install
npm run example:starter:dev
```

→ http://localhost:5174 — [examples/vite-react-rest-starter](examples/vite-react-rest-starter).

## Browser & environment

- **Browser only** — `createDatabase` needs `window` (not for SSR)
- **SharedWorker** — supported in Chromium, Firefox and Safari 16+ (macOS and iOS). Older Chrome for Android versions and some WebViews lack it; `mode: 'auto'` (default) then uses a dedicated worker per tab and `BroadcastChannel` for live updates
- **Schema** — use one `dbName` per app. Tabs may temporarily run different compatible schemas (upgrades are additive); only changed key paths give `SchemaMismatch`

## Performance

Comparable Chromium numbers for README / docs — **not** the soft-ceiling regression suites (`test:perf` / `bench:e2e`).

**What we measure:** sequential put/get + index query through `createDatabase` (`mode: 'shared'`) vs the same shapes on **Dexie** (main-thread IndexedDB). Plus a **cross-tab subscribe fan-out** number for worker-sync-db only (Dexie's cross-tab path was not measured).

**Caveats (read these):**

- Same machine / same run only — absolute ops/s move with CPU load; prefer ratios from one run.
- The Dexie comparison covers **CRUD in one tab** only. Dexie also delivers live updates across tabs (`liveQuery`, since 3.2); this bench does not measure that, so it says nothing about which is faster there.
- worker-sync-db pays **RPC + SharedWorker** overhead on every op; that is the cost of keeping storage, the queue and sync in one worker for all tabs.
- Numbers below are from the last maintainer regenerate, not from every CI job (CI runs the suite **report-only** and does not rewrite this table).

<!-- marketing-bench:start -->
<!-- generated by npm run bench:marketing — do not edit by hand -->
| Workload | worker-sync-db | Dexie (baseline) | Notes |
|----------|----------------:|-----------------:|-------|
| Put throughput (200 sequential) | **2.69k ops/s** | **4.45k ops/s** | Same docs; WSD pays SharedWorker RPC |
| Get throughput (200 sequential) | **8.44k ops/s** | **14.18k ops/s** | Key lookup |
| Put latency p50 / p95 | 0.20 / 0.50 ms | 0.20 / 0.40 ms | Single-op samples (n=50) |
| Get latency p50 / p95 | 0.10 / 0.20 ms | 0.10 / 0.20 ms | Single-op samples (n=50) |
| Cross-tab fan-out (40 puts → 2nd tab) | **690 events/s** (58.0 ms wall) | not measured | Dexie also updates across tabs (`liveQuery`); not benchmarked here |

_Last run: 2026-10-09 · Chromium (Playwright Desktop Chrome)_
<!-- marketing-bench:end -->

```bash
npm run example:install
npx playwright install chromium   # once
npm run bench:marketing           # writes docs/benchmarks/* and updates this table
```

JSON + markdown snippet: [docs/benchmarks/](docs/benchmarks/). Methodology notes: [docs/testing.md](docs/testing.md#marketing-benchmark).

## Development

```bash
npm test              # unit tests
npm run test:perf     # in-process core throughput / latency (fake-indexeddb)
npm run bench:e2e     # regression Chromium benches (soft ceilings)
npm run bench:marketing  # publishable vs-Dexie numbers (updates README table)
```

Details: [docs/testing.md](docs/testing.md).

## Documentation

**Hosted site (GitHub Pages):** [docs](https://profyt.github.io/jubilant-journey/docs/) · [demo](https://profyt.github.io/jubilant-journey/) — guides, copy-paste examples, and cross-nav.

| Path on Pages | Content |
|---------------|---------|
| `/jubilant-journey/` | Live todos demo |
| `/jubilant-journey/llms.txt` | Short brief for AI agents / LLM crawlers |
| `/jubilant-journey/llms-full.txt` | Extended agent brief |
| `/jubilant-journey/docs/` | Docs home (VitePress) |
| `/jubilant-journey/docs/ru/` | Russian docs |
| `/jubilant-journey/docs/guide/getting-started` | Getting started |
| `/jubilant-journey/docs/examples/` | TypeScript + React examples |

Repo markdown (source of truth for API wording; the site adapts these):

| Guide | Topics |
|-------|--------|
| [getting-started.md](docs/getting-started.md) | Schema, first app |
| [api.md](docs/api.md) | Full API |
| [react.md](docs/react.md) | Hooks |
| [sync.md](docs/sync.md) | Push/pull contract |
| [bundlers.md](docs/bundlers.md) | Vite / Webpack |
| [troubleshooting.md](docs/troubleshooting.md) | Common errors |
| [architecture.md](docs/architecture.md) | Internals (optional) |
| [testing.md](docs/testing.md) | Unit + performance + marketing benches |
| [benchmarks/](docs/benchmarks/) | Last marketing numbers (JSON + snippet) |
| [publishing.md](docs/publishing.md) | Dual publish: npmjs (`worker-sync-db`) + GitHub Packages (`@profyt/worker-sync-db`) |

Local docs preview: `npm run site:install && npm run docs:dev`.

## License

MIT
