import { dbError } from '../shared/errors.js';
import type {
  SyncDelegateResponse,
  SyncConfig,
} from '../shared/protocol.js';
import type {
  Conflict,
  FetchSyncConfig,
  PendingOp,
  RemoteChange,
  SyncSchedulerOptions,
  SyncStatus,
} from '../sync/RemoteSyncAdapter.js';
import type { ClientRegistry } from './ClientRegistry.js';
import type { DbEngine } from './DbEngine.js';

type PullResult = { changes: RemoteChange[]; nextCursor: string | null };
type PushResult = { applied: string[]; conflicts?: Array<{ opId: string; reason: string }> };

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
/** A hung request must not block sync for good. */
const FETCH_TIMEOUT_MS = 60_000;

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
  private rerun: { force: boolean } | null = null;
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
    scheduler: SyncSchedulerOptions = {},
  ) {
    this.debounceMs = scheduler.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.baseBackoffMs = scheduler.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = scheduler.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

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

  setSchedulerOptions(options: SyncSchedulerOptions): void {
    if (options.debounceMs !== undefined) this.debounceMs = options.debounceMs;
    if (options.baseBackoffMs !== undefined) {
      this.baseBackoffMs = options.baseBackoffMs;
    }
    if (options.maxBackoffMs !== undefined) {
      this.maxBackoffMs = options.maxBackoffMs;
    }
  }

  setConfig(config: SyncConfig | null): void {
    this.syncConfig = config;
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
      this.rerun = { force: options.force || Boolean(this.rerun?.force) };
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
      await this.exclusively(() =>
        config.kind === 'fetch'
          ? this.syncWithFetch(config)
          : this.syncWithDelegate(),
      );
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
    if (!missed || !succeeded || this.status.pending === this.status.failed) {
      return;
    }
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

  private async syncWithFetch(config: FetchSyncConfig): Promise<void> {
    const pending = await this.db.getPendingOps();
    if (pending.length > 0) {
      const headers = {
        'Content-Type': 'application/json',
        ...config.headers,
      };
      const pushRes = await fetch(config.pushUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ops: pending }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!pushRes.ok) {
        throw new Error(`Push failed: ${pushRes.status}`);
      }
      const pushBody = (await pushRes.json()) as PushResult;
      const conflicts = pushBody.conflicts ?? [];
      if (conflicts.length > 0) {
        await this.db.markPendingOpsFailed(conflicts);
        for (const conflict of conflicts) {
          this.emitConflict({
            kind: 'push',
            opId: conflict.opId,
            reason: conflict.reason,
          });
        }
      }
      await this.db.removePendingOps(pushBody.applied);
    }

    const cursor = await this.db.getCursor();
    const pullUrl = cursor
      ? `${config.pullUrl}?cursor=${encodeURIComponent(cursor)}`
      : config.pullUrl;
    const pullRes = await fetch(pullUrl, {
      headers: config.headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!pullRes.ok) {
      throw new Error(`Pull failed: ${pullRes.status}`);
    }
    const pullBody = (await pullRes.json()) as PullResult;
    await this.applyAndBroadcast(pullBody.changes);
    await this.db.setCursor(pullBody.nextCursor);
  }

  private async syncWithDelegate(): Promise<void> {
    const leader = this.registry.getSyncLeader();
    if (!leader) {
      throw new Error('No open tab can run the remote adapter');
    }

    const pending = await this.db.getPendingOps();
    if (pending.length > 0) {
      const pushResult = await this.delegatePush(leader.clientId, pending);
      const conflicts = pushResult.conflicts ?? [];
      if (conflicts.length > 0) {
        await this.db.markPendingOpsFailed(conflicts);
        for (const conflict of conflicts) {
          this.emitConflict({
            kind: 'push',
            opId: conflict.opId,
            reason: conflict.reason,
          });
        }
      }
      await this.db.removePendingOps(pushResult.applied);
    }

    const cursor = await this.db.getCursor();
    const pullResult = await this.delegatePull(leader.clientId, cursor);
    await this.applyAndBroadcast(pullResult.changes);
    await this.db.setCursor(pullResult.nextCursor);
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
      const { doc, applied, lww } = await this.db.applyRemoteChange(change);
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
      if (!applied) continue;
      const isDelete = change.kind === 'delete' || Boolean(doc._deleted);
      this.registry.broadcastChange({
        collection: change.collection,
        type: isDelete ? 'delete' : 'put',
        doc: isDelete ? null : doc,
        id: doc.id,
      });
    }
  }

  private delegatePull(
    leaderClientId: string,
    cursor: string | null,
  ): Promise<PullResult> {
    const requestId = crypto.randomUUID();
    return this.sendDelegate<PullResult>(leaderClientId, {
      kind: 'sync:pull',
      requestId,
      cursor,
    }, (msg) => {
      if (msg.kind === 'sync:pull:result') {
        return { changes: msg.changes, nextCursor: msg.nextCursor };
      }
      throw new Error('Unexpected delegate response');
    });
  }

  private delegatePush(
    leaderClientId: string,
    ops: PendingOp[],
  ): Promise<PushResult> {
    const requestId = crypto.randomUUID();
    return this.sendDelegate<PushResult>(leaderClientId, {
      kind: 'sync:push',
      requestId,
      ops,
    }, (msg) => {
      if (msg.kind === 'sync:push:result') {
        return { applied: msg.applied, conflicts: msg.conflicts };
      }
      throw new Error('Unexpected delegate response');
    });
  }

  private sendDelegate<T>(
    leaderClientId: string,
    request: import('../shared/protocol.js').SyncDelegateRequest,
    parse: (msg: SyncDelegateResponse) => T,
  ): Promise<T> {
    const leader = this.registry.get(leaderClientId);
    if (!leader) {
      return Promise.reject(dbError('NotConnected', 'Sync leader disconnected'));
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.delegateWaiters.delete(request.requestId);
        this.registry.rotateSyncLeader(leaderClientId);
        reject(new Error('Sync delegate timeout'));
      }, 30_000);

      this.delegateWaiters.set(request.requestId, {
        clientId: leaderClientId,
        resolve: (msg) => {
          try {
            resolve(parse(msg));
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
        reject,
        timer,
      });

      leader.port.postMessage(request);
    });
  }
}
