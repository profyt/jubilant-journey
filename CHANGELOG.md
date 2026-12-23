# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.1] - 2026-12-23

### Added

- Recipes page in the docs, in English and Russian
- `npm run docs:check` type-checks every example in the docs; it runs in CI

### Changed

- The live demo shows two devices, a server between them and a network switch on each

### Fixed

- With `resolveConflict`, an offline edit made later than the other device's edit replaced it on a last-write-wins server without asking the resolver. The client now pulls before it pushes.
- `PendingOp.base` of several edits sent as one is the version the server knows, not one that never left the device
- React hooks infer document types from `db` in the published package; both entry points now share one `DatabaseClient` declaration

## [0.4.0] - 2026-12-23

### Added

- Paged pull: return `hasMore: true` and the client pulls on; the cursor is saved after every page
- `remote.getHeaders` for expiring tokens, with one retry after a `401`
- `remote.eventsUrl` (server-sent events) and `RemoteSyncAdapter.subscribe` to sync as soon as the server has changes
- `resolveConflict` to merge remote versions with unsynced local edits
- `syncOptions`: debounce, backoff, `pushBatchSize`, `coalesce`, `tombstoneTtlMs`
- `purgeDeleted()` and `requestPersistentStorage()`
- `PendingOp.base`: the revision an edit was made on
- Reference server on Hono and Postgres (`examples/sync-server`) and a protocol check for any server (`worker-sync-db/conformance`, `npx worker-sync-db-conformance`)

### Fixed

- `useQuery` re-runs when `index`, `range` or `limit` change and ignores late answers; `filter` / `orderBy` changes apply without a new query
- Every `subscribe` listener gets events for its own filter (the first one used to decide for all)
- Without SharedWorker: writes from tabs without a subscription reach other tabs, and tabs no longer push the same ops at once
- An edit is always newer than the version it was based on, even if the device clock is behind
- `putMany`, `deleteMany`, `clear` and `batch` respect `pauseSync()`
- Ops left from the previous session are pushed when the database opens
- Sync requests time out after 60 seconds instead of blocking sync for good

- Schema upgrades no longer fail with `VersionError`: the IndexedDB version now grows by one instead of being a schema hash
- An open tab closes its connection when another tab needs to upgrade, then reopens on the next operation
- Delegate sync: a throwing `pull` / `push` sets `lastError`, keeps the cursor and schedules a retry (was reported as success)
- Pending ops are pushed in write order; `PendingOp.seq` added
- Writes made while a sync is running are pushed right after it
- Another tab takes over delegate sync when the leader tab closes, crashes or stops answering
- Remaining tabs recover when the browser restarts the SharedWorker after the first tab closes (WebKit); every call used to fail with `Database not initialized`
- `withOptimisticPut` restores the previous document after a failed update (was deleting it)
- Concurrent writes and remote changes to one document no longer overwrite each other between read and write

### Changed

- Pending edits to one document are pushed as one op (`syncOptions.coalesce: false` restores the old behaviour), at most 100 per request
- Local edits that lose to a newer remote version are removed from the queue
- `onConflict` no longer reports a device's own push coming back in a pull
- Removing a collection from the schema keeps its stored data (was deleted on upgrade)
- A changed `keyPath` is reported as `SchemaMismatch` across sessions too, not only within one worker

## [0.3.0] - 2026-10-20

### Added

- `onConflict` LWW inspect events on pull (`kind: 'lww'`, `outcome: 'local-wins' | 'remote-applied'`) alongside push conflicts (`kind: 'push'`) (#51)
- Sync queue UX: `getPendingOps()`, `discardPendingOps()`, `discardFailedOps()`; `SyncStatus.failed` + `PendingOp.failedReason` after push conflicts (#53)
- `batch()` op types `putMany` and `clear` for multi-collection atomic flows (#54)
- Example starter: `examples/vite-react-rest-starter` (Vite + React + TS, fetch sync with auth headers) (#52)
- Playwright Chromium persistence / quota stress (`e2e/bench/persistence-quota.spec.ts`) beyond fake-idb (#50)

### Changed

- `Conflict` is a discriminated union (`kind: 'push' | 'lww'`); push payloads now include `kind: 'push'` (additive field)
- CI: `webkit-smoke` is a hard gate (removed `continue-on-error`); Playwright WebKit retries + poll waits (#49)
- Bench harness uses `mode: 'auto'` and reports real `getWorkerMode()` / `getCrossTabTransport()` (WebKit-safe)

## [0.2.0] - 2026-10-20

### Added

- `batch(ops)` — multi-collection put/delete in one IndexedDB transaction (documented IDB limits; LWW, not CRDT)
- `pauseSync()` / `resumeSync()` and `SyncStatus.paused`; fetch-mode `onConflict` via worker conflict events; sync UX docs (auth headers, progress)
- `useLiveQuery` alias + client-side `QueryOptions.filter` / `orderBy`
- Optimistic UI helpers: `createTempId` / `isTempId` / `withOptimisticPut` (+ `docs/optimistic.md`)
- `getDiagnostics()` — worker mode, cross-tab transport, queue depth, last sync error
- Docs: schema migrations / semver checklist (`docs/migrations.md`)
- Persistence stress tests (large queue, reload mid-sync, soft large-payload)
- CI: soft WebKit Playwright smoke job (`webkit-smoke`, continue-on-error)

## [0.1.2] - 2026-10-12

### Added

- `defineCollection<TDoc>()` + stronger `InferDoc` / `DocInput`
- Dedicated-mode DX: `getWorkerMode()` / `getCrossTabTransport()`, optional `BroadcastChannel` cross-tab relay (`crossTabFallback`, default `auto`)
- Schema migrations: compatible additive schema changes on reconnect; `describeSchemaChange()`
- Sync scheduler: debounce after mutations, exponential backoff + jitter, `SyncStatus.nextSyncAt`
- `count(collection, opts?)`
- Bulk writes: `putMany`, `deleteMany`, soft-delete `clear`

### Changed

- E2E: cross-tab SharedWorker fan-out asserts document visibility on the reader tab (hard CI gate)

## [0.1.1] - 2026-10-12

### Added

- Agent discoverability files in the published tarball: `AGENTS.md`, `llms.txt`, `llms-full.txt`
- Dual-publish CI: npmjs (`worker-sync-db`) + GitHub Packages (`@profyt/worker-sync-db`) on `v*` tags (see `docs/publishing.md`)
- Russian VitePress docs locale and polished RU copy on the Pages site (docs-only; not runtime API)

### Changed

- Package metadata: richer `keywords`, `repository` / `homepage` for npm and GitHub Packages linking

## [0.1.0] - 2026-10-09

### Added

- Initial `createDatabase` client: typed `get` / `put` / `delete` / `query` / `subscribe`
- SharedWorker + DedicatedWorker fallback (`mode: 'auto' | 'shared' | 'dedicated'`)
- Offline-first remote sync (delegate adapter or fetch config)
- React hooks export (`worker-sync-db/react`): `useQuery`, `useSubscribe`, `useSyncStatus`, `DatabaseProvider`
- Package metadata for npm publish (`exports`, `files`, `sideEffects`, `LICENSE`)
- GitHub Pages docs site (VitePress) alongside the live demo: guides, TypeScript/React examples, Demo ↔ Docs navigation

### Fixed

- Remote pull changes now fan out to `subscribe` listeners
- Sync queue only enqueues when `remote` is configured
- `IDBKeyRange` construction for only / lowerBound / upperBound

[0.2.0]: https://github.com/profyt/jubilant-journey/releases/tag/v0.2.0
[0.1.2]: https://github.com/profyt/jubilant-journey/releases/tag/v0.1.2
[0.1.1]: https://github.com/profyt/jubilant-journey/releases/tag/v0.1.1
[0.1.0]: https://github.com/profyt/jubilant-journey/releases/tag/v0.1.0
