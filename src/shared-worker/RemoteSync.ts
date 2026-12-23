import type {
  SyncConfig,
  SyncDelegateRequest,
  SyncDelegateResponse,
} from '../shared/protocol.js';
import type {
  Conflict,
  PendingOp,
  PullResult,
  PushResult,
  RemoteChange,
  SyncOptions,
  SyncStatus,
} from '../sync/RemoteSyncAdapter.js';
import type { ClientRegistry } from './ClientRegistry.js';
import type { DbEngine } from './DbEngine.js';
import { RemoteEvents } from './RemoteEvents.js';

type FetchConfig = Extract<SyncConfig, { kind: 'fetch' }>;

interface Transport {
  push(ops: PendingOp[]): Promise<PushResult>;
  pull(cursor: string | null): Promise<PullResult>;
}

/** Ops for one document that are pushed as one: the latest stands for all. */
type OpGroup = PendingOp[];

type DelegateResult<K extends SyncDelegateResponse['kind']> = Extract<
  SyncDelegateResponse,
  { kind: K }
>;

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
/** A hung request must not block sync for good. */
const FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_PUSH_BATCH_SIZE = 100;
const PURGE_INTERVAL_MS = 3_600_000;
/** Give up on a document that keeps changing while its conflict is resolved. */
const MAX_RESOLVE_ATTEMPTS = 5;

export class RemoteSync {
  private status: SyncStatus = {
    pending: 0,
    failed: 0,
    lastSyncAt: null,
    lastError: null,
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    nextSyncAt: null,
    paused: false,
  };

  private syncConfig: SyncConfig | null = null;
  private syncing = false;
  /** A sync was requested while one was running. */
  private rerun: { force: boolean; remoteChanged: boolean } | null = null;
  private resolvesConflicts = false;
  private events: RemoteEvents | null = null;
  private pushBatchSize = DEFAULT_PUSH_BATCH_SIZE;
  private coalesce = true;
  private tombstoneTtlMs: number | null = null;
  private lastPurgeAt = 0;
  private onConflict?: (conflict: Conflict) => void;
  private readonly delegateWaiters = new Map<
    string,
    {
      clientId: string;
      resolve: (value: SyncDelegateResponse) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private debounceMs: number;
  private baseBackoffMs: number;
  private maxBackoffMs: number;
  private failureAttempt = 0;
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly db: DbEngine,
    private readonly registry: ClientRegistry,
    options: SyncOptions = {},
  ) {
    this.debounceMs = DEFAULT_DEBOUNCE_MS;
    this.baseBackoffMs = DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = DEFAULT_MAX_BACKOFF_MS;
    this.setSchedulerOptions(options);

    registry.setLeaderListener((next, previous) => {
      for (const [id, active] of [
        [previous, false],
        [next, true],
      ] as const) {
        if (id) registry.sendToClient(id, { kind: 'sync:live', active });
      }
    });

    if (typeof self !== 'undefined' && 'addEventListener' in self) {
      self.addEventListener('online', () => {
        this.status.online = true;
        this.failureAttempt = 0;
        this.broadcastStatus();
        this.scheduleSync({ debounceMs: 0 });
      });
      self.addEventListener('offline', () => {
        this.status.online = false;
        this.clearSchedule();
        this.broadcastStatus();
      });
    }
  }

  setSchedulerOptions(options: SyncOptions): void {
    if (options.debounceMs !== undefined) this.debounceMs = options.debounceMs;
    if (options.baseBackoffMs !== undefined) {
      this.baseBackoffMs = options.baseBackoffMs;
    }
    if (options.maxBackoffMs !== undefined) {
      this.maxBackoffMs = options.maxBackoffMs;
    }
    if (options.pushBatchSize !== undefined) {
      this.pushBatchSize = Math.max(1, Math.floor(options.pushBatchSize));
    }
    if (options.coalesce !== undefined) this.coalesce = options.coalesce;
    if (options.tombstoneTtlMs !== undefined) {
      this.tombstoneTtlMs = options.tombstoneTtlMs;
    }
  }

  setResolvesConflicts(value: boolean): void {
    this.resolvesConflicts = value;
  }

  setConfig(config: SyncConfig | null): void {
    const eventsChanged =
      eventsKey(this.syncConfig) !== eventsKey(config);
    this.syncConfig = config;
    if (!eventsChanged) return;
    this.events?.stop();
    this.events =
      config?.kind === 'fetch' && config.eventsUrl
        ? new RemoteEvents({
            url: config.eventsUrl,
            lockName: `worker-sync-db:${this.db.getName()}:events`,
            getHeaders: (unauthorized) =>
              this.requestHeaders(config, unauthorized),
            onChange: () => this.remoteChanged(),
          })
        : null;
  }

  hasConfig(): boolean {
    return this.syncConfig !== null;
  }

  setOnConflict(handler: ((conflict: Conflict) => void) | undefined): void {
    this.onConflict = handler;
  }

  getStatus(): SyncStatus {
    return { ...this.status };
  }

  async refreshPendingCount(): Promise<void> {
    const pending = await this.db.getPendingOps();
    this.status.pending = pending.length;
    this.status.failed = pending.filter((op) => Boolean(op.failedReason)).length;
    this.broadcastStatus();
  }

  async getPendingOps(): Promise<PendingOp[]> {
    return this.db.getPendingOps();
  }

  /**
   * Remove pending ops by id. Empty / omitted `opIds` clears the entire queue.
   * Returns updated sync status.
   */
  async discardPendingOps(opIds?: string[]): Promise<SyncStatus> {
    if (opIds === undefined || opIds.length === 0) {
      const all = await this.db.getPendingOps();
      await this.db.removePendingOps(all.map((o) => o.opId));
    } else {
      await this.db.removePendingOps(opIds);
    }
    await this.refreshPendingCount();
    return this.getStatus();
  }

  /** Remove only ops marked with `failedReason` after a push conflict. */
  async discardFailedOps(): Promise<SyncStatus> {
    const failed = (await this.db.getPendingOps()).filter((o) =>
      Boolean(o.failedReason),
    );
    if (failed.length > 0) {
      await this.db.removePendingOps(failed.map((o) => o.opId));
    }
    await this.refreshPendingCount();
    return this.getStatus();
  }

  broadcastStatus(): void {
    this.registry.broadcast({
      kind: 'syncStatus',
      status: this.getStatus(),
    });
  }

  handleDelegateResponse(msg: SyncDelegateResponse): void {
    const waiter = this.delegateWaiters.get(msg.requestId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.delegateWaiters.delete(msg.requestId);
    if (msg.kind === 'sync:error') {
      waiter.reject(new Error(msg.message));
      return;
    }
    waiter.resolve(msg);
  }

  /** Fail requests sent to a closed tab now instead of waiting for a timeout. */
  handleClientGone(clientId: string): void {
    for (const [requestId, waiter] of this.delegateWaiters) {
      if (waiter.clientId !== clientId) continue;
      clearTimeout(waiter.timer);
      this.delegateWaiters.delete(requestId);
      waiter.reject(new Error('Sync leader disconnected'));
    }
  }

  /**
   * Debounced auto-sync after mutations. No-op when offline, paused, or no remote.
   */
  scheduleSync(options?: { debounceMs?: number }): void {
    if (!this.syncConfig || !this.status.online || this.status.paused) {
      return;
    }
    const wait = options?.debounceMs ?? this.debounceMs;
    this.armTimer(wait);
  }

  /** The server has news: sync soon, also when a sync is already running. */
  remoteChanged(): void {
    if (this.syncing) {
      this.rerun = { force: this.rerun?.force ?? false, remoteChanged: true };
      return;
    }
    this.scheduleSync();
  }

  /** Remove old synced tombstones, at most once an hour. */
  async purgeTombstones(): Promise<void> {
    if (this.tombstoneTtlMs === null) return;
    if (Date.now() - this.lastPurgeAt < PURGE_INTERVAL_MS) return;
    this.lastPurgeAt = Date.now();
    await this.db.purgeDeleted(this.tombstoneTtlMs);
  }

  /** Suspend automatic sync (debounce / backoff). Explicit `syncNow()` still runs. */
  pauseSync(): SyncStatus {
    this.status.paused = true;
    this.clearSchedule();
    this.broadcastStatus();
    return this.getStatus();
  }

  /** Resume automatic sync; schedules an immediate debounce when online. */
  resumeSync(): SyncStatus {
    this.status.paused = false;
    this.broadcastStatus();
    if (this.syncConfig && this.status.online) {
      this.scheduleSync({ debounceMs: 0 });
    }
    return this.getStatus();
  }

  /** Cancel pending debounce / backoff timers (tests / teardown). */
  dispose(): void {
    this.clearSchedule();
    this.events?.stop();
    this.events = null;
    for (const waiter of this.delegateWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('RemoteSync disposed'));
    }
    this.delegateWaiters.clear();
  }

  /**
   * Immediate sync (user/API). Clears debounce; on failure schedules backoff retry.
   */
  async syncNow(): Promise<SyncStatus> {
    this.clearSchedule();
    return this.runSync({ force: true });
  }

  private armTimer(delayMs: number, force = false): void {
    if (this.scheduleTimer !== null) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    const nextSyncAt = Date.now() + delayMs;
    this.status.nextSyncAt = nextSyncAt;
    this.broadcastStatus();
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = null;
      this.status.nextSyncAt = null;
      void this.runSync({ force });
    }, delayMs);
  }

  private clearSchedule(): void {
    if (this.scheduleTimer !== null) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = null;
    }
    if (this.status.nextSyncAt !== null) {
      this.status.nextSyncAt = null;
      this.broadcastStatus();
    } else {
      this.status.nextSyncAt = null;
    }
  }

  private async runSync(options: { force: boolean }): Promise<SyncStatus> {
    if (this.syncing) {
      this.rerun = {
        force: options.force || Boolean(this.rerun?.force),
        remoteChanged: Boolean(this.rerun?.remoteChanged),
      };
      return this.getStatus();
    }
    if (!this.syncConfig) {
      await this.refreshPendingCount();
      return this.getStatus();
    }
    if (!options.force && (this.status.paused || !this.status.online)) {
      return this.getStatus();
    }

    this.syncing = true;
    this.rerun = null;
    let succeeded = false;
    try {
      const config = this.syncConfig;
      const transport =
        config.kind === 'fetch'
          ? this.fetchTransport(config)
          : this.delegateTransport();
      await this.exclusively(async () => {
        // A last-write-wins server accepts a later edit as is, so the conflict
        // has to be found and merged here before the push replaces its version.
        if (
          this.resolvesConflicts &&
          (await this.db.getPendingOps()).length > 0
        ) {
          await this.pullChanges(transport);
        }
        await this.pushPending(transport);
        await this.pullChanges(transport);
      });
      await this.purgeTombstones();
      this.status.lastSyncAt = Date.now();
      this.status.lastError = null;
      this.failureAttempt = 0;
      succeeded = true;
    } catch (err) {
      this.status.lastError =
        err instanceof Error ? err.message : 'Sync failed';
      this.failureAttempt += 1;
      this.scheduleBackoff();
    } finally {
      this.syncing = false;
      await this.refreshPendingCount();
      this.runMissedSync(succeeded);
    }
    return this.getStatus();
  }

  /**
   * Without SharedWorker every tab has its own worker over the same queue.
   * Taking turns keeps them from pushing the same ops at the same time.
   */
  private async exclusively(run: () => Promise<void>): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.locks) return run();
    await navigator.locks.request(
      `worker-sync-db:${this.db.getName()}:sync`,
      run,
    );
  }

  /** Push writes that arrived mid-sync. After a failure, backoff covers them. */
  private runMissedSync(succeeded: boolean): void {
    const missed = this.rerun;
    this.rerun = null;
    if (!missed || !succeeded) return;
    const hasWrites = this.status.pending > this.status.failed;
    if (!hasWrites && !missed.remoteChanged) return;
    if (!missed.force && (this.status.paused || !this.status.online)) return;
    this.armTimer(0, missed.force);
  }

  private scheduleBackoff(): void {
    if (!this.syncConfig || !this.status.online || this.status.paused) {
      return;
    }
    const exp = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.max(0, this.failureAttempt - 1),
    );
    const jitter = Math.floor(Math.random() * Math.max(1, exp * 0.2));
    this.armTimer(exp + jitter);
  }

  private async pushPending(transport: Transport): Promise<void> {
    const groups = groupOps(await this.db.getPendingOps(), this.coalesce);
    for (let i = 0; i < groups.length; i += this.pushBatchSize) {
      const batch = groups.slice(i, i + this.pushBatchSize);
      const opIdsBySentId = new Map(
        batch.map((group) => [
          group.at(-1)!.opId,
          group.map((op) => op.opId),
        ]),
      );
      const result = await transport.push(
        // The latest edit, but based on the version the server knows: the
        // versions in between never left this device.
        batch.map((group) => ({ ...group.at(-1)!, base: group[0]!.base })),
      );

      const conflicts = result.conflicts ?? [];
      await this.db.markPendingOpsFailed(
        conflicts.flatMap(({ opId, reason }) =>
          (opIdsBySentId.get(opId) ?? [opId]).map((id) => ({
            opId: id,
            reason,
          })),
        ),
      );
      for (const { opId, reason } of conflicts) {
        this.emitConflict({ kind: 'push', opId, reason });
      }
      await this.db.removePendingOps(
        result.applied.flatMap((opId) => opIdsBySentId.get(opId) ?? [opId]),
      );
    }
  }

  private async pullChanges(transport: Transport): Promise<void> {
    let cursor = await this.db.getCursor();
    for (;;) {
      const page = await transport.pull(cursor);
      await this.applyAndBroadcast(page.changes);
      // Saved per page: an interrupted first sync continues where it stopped.
      await this.db.setCursor(page.nextCursor);
      if (!page.hasMore) return;
      if (page.nextCursor === null || page.nextCursor === cursor) {
        throw new Error('Pull returned hasMore without a new nextCursor');
      }
      cursor = page.nextCursor;
    }
  }

  private fetchTransport(config: FetchConfig): Transport {
    return {
      push: async (ops) => {
        const response = await this.fetchWithHeaders(config, config.pushUrl, {
          method: 'POST',
          body: JSON.stringify({ ops }),
        });
        if (!response.ok) throw new Error(`Push failed: ${response.status}`);
        return (await response.json()) as PushResult;
      },
      pull: async (cursor) => {
        const separator = config.pullUrl.includes('?') ? '&' : '?';
        const url = cursor
          ? `${config.pullUrl}${separator}cursor=${encodeURIComponent(cursor)}`
          : config.pullUrl;
        const response = await this.fetchWithHeaders(config, url, {});
        if (!response.ok) throw new Error(`Pull failed: ${response.status}`);
        return (await response.json()) as PullResult;
      },
    };
  }

  private async fetchWithHeaders(
    config: FetchConfig,
    url: string,
    init: { method?: string; body?: string },
  ): Promise<Response> {
    const send = async (unauthorized: boolean) =>
      fetch(url, {
        ...init,
        headers: {
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(await this.requestHeaders(config, unauthorized)),
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    const response = await send(false);
    return response.status === 401 && config.dynamicHeaders
      ? send(true)
      : response;
  }

  private async requestHeaders(
    config: FetchConfig,
    unauthorized: boolean,
  ): Promise<Record<string, string>> {
    if (!config.dynamicHeaders) return { ...config.headers };
    const { headers } = await this.askLeader('sync:headers:result', {
      kind: 'sync:headers',
      requestId: crypto.randomUUID(),
      unauthorized,
    });
    return { ...config.headers, ...headers };
  }

  private delegateTransport(): Transport {
    return {
      push: (ops) =>
        this.askLeader('sync:push:result', {
          kind: 'sync:push',
          requestId: crypto.randomUUID(),
          ops,
        }),
      pull: (cursor) =>
        this.askLeader('sync:pull:result', {
          kind: 'sync:pull',
          requestId: crypto.randomUUID(),
          cursor,
        }),
    };
  }

  private emitConflict(conflict: Conflict): void {
    this.onConflict?.(conflict);
    this.registry.broadcast({
      kind: 'conflict',
      conflict,
    });
  }

  private async applyAndBroadcast(changes: RemoteChange[]): Promise<void> {
    for (const change of changes) {
      const doc = await this.mergeChange(change);
      if (!doc) continue;
      const isDelete = Boolean(doc._deleted);
      this.registry.broadcastChange({
        collection: change.collection,
        type: isDelete ? 'delete' : 'put',
        doc: isDelete ? null : doc,
        id: doc.id,
      });
    }
  }

  /** Returns the document if its local copy changed. */
  private async mergeChange(
    change: RemoteChange,
  ): Promise<RemoteChange['doc'] | null> {
    for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt++) {
      const { doc, applied, lww, conflict } = await this.db.applyRemoteChange(
        change,
        this.resolvesConflicts ? 'ask' : 'lww',
      );
      if (conflict) {
        const { resolution } = await this.askLeader('sync:resolve:result', {
          kind: 'sync:resolve',
          requestId: crypto.randomUUID(),
          conflict: {
            collection: change.collection,
            id: change.doc.id,
            local: conflict,
            remote: { ...change.doc, _deleted: change.kind === 'delete' },
          },
        });
        const settled = await this.db.settleConflict(
          change,
          conflict,
          resolution,
        );
        if (!settled) continue; // edited meanwhile: look again
        if (resolution !== 'remote') {
          this.rerun = {
            force: this.rerun?.force ?? false,
            remoteChanged: true,
          };
        }
        return settled;
      }
      if (lww) {
        this.emitConflict({
          kind: 'lww',
          collection: change.collection,
          id: String(doc.id),
          outcome: lww.outcome,
          local: lww.local,
          remote: lww.remote,
          reason:
            lww.outcome === 'local-wins'
              ? 'local document wins last-write-wins'
              : 'remote document applied over local (last-write-wins)',
        });
      }
      return applied ? doc : null;
    }
    throw new Error(
      `Document ${change.collection}/${change.doc.id} kept changing during conflict resolution`,
    );
  }

  /** Run something that needs app code: the leader tab does it. */
  private askLeader<K extends SyncDelegateResponse['kind']>(
    expected: K,
    request: SyncDelegateRequest,
  ): Promise<DelegateResult<K>> {
    const leader = this.registry.getSyncLeader();
    if (!leader) {
      return Promise.reject(new Error('No open tab can run the sync handlers'));
    }
    const { clientId } = leader;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.delegateWaiters.delete(request.requestId);
        this.registry.rotateSyncLeader(clientId);
        reject(new Error('Sync delegate timeout'));
      }, 30_000);

      this.delegateWaiters.set(request.requestId, {
        clientId,
        resolve: (msg) => {
          if (msg.kind === expected) resolve(msg as DelegateResult<K>);
          else reject(new Error('Unexpected delegate response'));
        },
        reject,
        timer,
      });

      leader.port.postMessage(request);
    });
  }
}

function eventsKey(config: SyncConfig | null): string {
  return config?.kind === 'fetch' && config.eventsUrl
    ? JSON.stringify([config.eventsUrl, config.headers, config.dynamicHeaders])
    : '';
}

/** Groups keep the position of their first op, so creations stay in order. */
function groupOps(ops: PendingOp[], coalesce: boolean): OpGroup[] {
  if (!coalesce) return ops.map((op) => [op]);
  const groups = new Map<string, OpGroup>();
  for (const op of ops) {
    const key = JSON.stringify([op.collection, op.doc.id]);
    const group = groups.get(key);
    if (group) group.push(op);
    else groups.set(key, [op]);
  }
  return [...groups.values()];
}
