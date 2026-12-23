import { matchesFilter } from '../shared/protocol.js';
import type {
  BatchOp,
  BatchResultItem,
  ChangeEventPayload,
  QueryFilter,
  SyncConfig,
  WorkerEvent,
} from '../shared/protocol.js';
import type {
  CollectionSchema,
  DocInput,
  InferDoc,
  QueryOptions,
} from '../shared/schema.js';
import type {
  Conflict,
  FetchSyncConfig,
  PendingOp,
  RemoteSyncAdapter,
  ResolveConflict,
  SyncOptions,
  SyncStatus,
} from '../sync/RemoteSyncAdapter.js';
import { dedicatedWorkerUrl, sharedWorkerUrl } from '../workerUrls.js';
import { applyClientQueryOptions } from './applyClientQuery.js';
import { createCrossTabBroadcaster } from './crossTabBroadcast.js';
import { connectDedicatedWorker } from './DedicatedWorkerBridge.js';
import type { PortBridge } from './PortBridge.js';
import { connectSharedWorker } from './SharedWorkerBridge.js';

export type WorkerMode = 'auto' | 'shared' | 'dedicated';

/** How to fan out live changes when SharedWorker is unavailable. */
export type CrossTabFallback = 'none' | 'broadcast-channel' | 'auto';

export type CrossTabTransport = 'shared-worker' | 'broadcast-channel' | 'none';

/** Snapshot for debugging worker / sync health (read-only). */
export type DatabaseDiagnostics = {
  workerMode: 'shared' | 'dedicated';
  crossTabTransport: CrossTabTransport;
  /** Alias of `pending` — ops waiting in the sync queue. */
  queueDepth: number;
  pending: number;
  lastSyncAt: number | null;
  lastError: string | null;
  nextSyncAt: number | null;
  online: boolean;
  paused: boolean;
};

export type RemoteConfig = RemoteSyncAdapter | FetchSyncConfig;

export interface CreateDatabaseOptions<S extends CollectionSchema> {
  schema: S;
  dbName: string;
  sharedWorker?: string | URL;
  dedicatedWorker?: string | URL;
  mode?: WorkerMode;
  /**
   * Cross-tab live updates when resolved mode is `dedicated`.
   * - `auto` (default): use `BroadcastChannel` in dedicated mode
   * - `broadcast-channel`: always enable BC relay (even alongside SharedWorker — usually unnecessary)
   * - `none`: no cross-tab relay in dedicated mode
   */
  crossTabFallback?: CrossTabFallback;
  remote?: RemoteConfig;
  /**
   * Inspect hook for push conflicts and pull LWW outcomes.
   * Does not change default last-write-wins behaviour (not a CRDT resolver).
   */
  onConflict?: (conflict: Conflict) => void;
  /**
   * Decide what to do when the server has a newer version of a document that
   * also has unsynced edits here. Without it the later write wins. With it,
   * the server's version is always taken for documents without local edits.
   */
  resolveConflict?: ResolveConflict;
  /** Sync timing, batching and cleanup. */
  syncOptions?: SyncOptions;
}

export type ChangeEvent<T> = {
  type: 'put' | 'delete';
  collection: string;
  doc: T | null;
  id: string;
};

export interface DatabaseClient<S extends CollectionSchema> {
  /** Resolved runtime worker mode (`shared` or `dedicated`). */
  getWorkerMode(): 'shared' | 'dedicated';
  /** How live multi-tab changes are delivered. */
  getCrossTabTransport(): CrossTabTransport;
  get<C extends keyof S & string>(
    collection: C,
    id: string,
  ): Promise<InferDoc<S, C> | null>;
  put<C extends keyof S & string>(
    collection: C,
    doc: DocInput<S, C>,
  ): Promise<InferDoc<S, C>>;
  putMany<C extends keyof S & string>(
    collection: C,
    docs: Array<Record<string, unknown> & { id: string }>,
  ): Promise<InferDoc<S, C>[]>;
  delete<C extends keyof S & string>(
    collection: C,
    id: string,
  ): Promise<InferDoc<S, C>>;
  deleteMany<C extends keyof S & string>(
    collection: C,
    ids: string[],
  ): Promise<InferDoc<S, C>[]>;
  /** Soft-delete all non-deleted documents in the collection. */
  clear<C extends keyof S & string>(collection: C): Promise<InferDoc<S, C>[]>;
  /**
   * Apply put/delete ops across collections in one IndexedDB transaction.
   * Missing delete targets are skipped. See docs for IDB limits.
   */
  batch(ops: BatchOp[]): Promise<BatchResultItem[]>;
  query<C extends keyof S & string>(
    collection: C,
    opts?: QueryOptions,
  ): Promise<InferDoc<S, C>[]>;
  count<C extends keyof S & string>(
    collection: C,
    opts?: Omit<QueryOptions, 'limit'>,
  ): Promise<number>;
  subscribe<C extends keyof S & string>(
    collection: C,
    listener: (event: ChangeEvent<InferDoc<S, C>>) => void,
    filter?: QueryFilter,
  ): () => void;
  syncNow(): Promise<SyncStatus>;
  getSyncStatus(): Promise<SyncStatus>;
  /** Snapshot of ops waiting in the sync queue (includes `failedReason` when set). */
  getPendingOps(): Promise<PendingOp[]>;
  /**
   * Discard pending ops. Pass `opIds` to remove specific ops; omit / empty
   * array clears the entire queue. Prefer `discardFailedOps()` for conflicts.
   */
  discardPendingOps(opIds?: string[]): Promise<SyncStatus>;
  /** Discard ops marked failed after a push conflict. Retry the rest with `syncNow()`. */
  discardFailedOps(): Promise<SyncStatus>;
  /** Worker mode, cross-tab transport, queue depth, last sync error. */
  getDiagnostics(): Promise<DatabaseDiagnostics>;
  /** Suspend automatic sync (debounce/backoff). `syncNow()` still runs. */
  pauseSync(): Promise<SyncStatus>;
  /**
   * Physically remove soft-deleted documents from this device and return how
   * many. Deletes that are not synced yet are kept.
   */
  purgeDeleted(options?: { olderThanMs?: number }): Promise<number>;
  /** Resume automatic sync and schedule a near-immediate attempt when online. */
  resumeSync(): Promise<SyncStatus>;
  onSyncStatusChange(listener: (status: SyncStatus) => void): () => void;
  close(): void;
}

export function isSharedWorkerSupported(): boolean {
  return typeof SharedWorker !== 'undefined';
}

export function resolveWorkerMode(mode: WorkerMode = 'auto'): 'shared' | 'dedicated' {
  if (mode === 'shared') {
    if (!isSharedWorkerSupported()) {
      throw new Error('SharedWorker is not supported');
    }
    return 'shared';
  }
  if (mode === 'dedicated') {
    return 'dedicated';
  }
  return isSharedWorkerSupported() ? 'shared' : 'dedicated';
}

export function resolveCrossTabFallback(
  workerMode: 'shared' | 'dedicated',
  option: CrossTabFallback = 'auto',
): 'none' | 'broadcast-channel' {
  if (option === 'none') return 'none';
  if (option === 'broadcast-channel') return 'broadcast-channel';
  return workerMode === 'dedicated' ? 'broadcast-channel' : 'none';
}

function isFetchSyncConfig(remote: RemoteConfig): remote is FetchSyncConfig {
  return 'pullUrl' in remote && 'pushUrl' in remote;
}

/** Functions cannot be posted to a worker; relative URLs mean the page's. */
function toWorkerConfig(config: FetchSyncConfig): SyncConfig {
  const absolute = (url: string) => new URL(url, location.href).href;
  return {
    kind: 'fetch',
    pullUrl: absolute(config.pullUrl),
    pushUrl: absolute(config.pushUrl),
    headers: config.headers,
    eventsUrl: config.eventsUrl && absolute(config.eventsUrl),
    dynamicHeaders: Boolean(config.getHeaders),
  };
}

export async function createDatabase<S extends CollectionSchema>(
  options: CreateDatabaseOptions<S>,
): Promise<DatabaseClient<S>> {
  if (typeof window === 'undefined') {
    throw new Error(
      'createDatabase requires a browser environment (window is undefined)',
    );
  }

  const resolvedMode = resolveWorkerMode(options.mode);
  const fallback = resolveCrossTabFallback(
    resolvedMode,
    options.crossTabFallback ?? 'auto',
  );
  const remoteAdapter = options.remote && !isFetchSyncConfig(options.remote)
    ? options.remote
    : undefined;
  const fetchConfig =
    options.remote && isFetchSyncConfig(options.remote)
      ? options.remote
      : undefined;
  const sync = fetchConfig
    ? toWorkerConfig(fetchConfig)
    : remoteAdapter
      ? ({ kind: 'delegate' } as const)
      : undefined;
  const handlers = {
    remote: remoteAdapter,
    getHeaders: fetchConfig?.getHeaders,
    resolveConflict: options.resolveConflict,
    onConflict: options.onConflict,
    syncOptions: options.syncOptions,
    sync,
  };

  const resolvedSharedWorker = options.sharedWorker ?? sharedWorkerUrl;
  const resolvedDedicatedWorker = options.dedicatedWorker ?? dedicatedWorkerUrl;

  let bridge: PortBridge;
  if (resolvedMode === 'shared') {
    bridge = await connectSharedWorker({
      dbName: options.dbName,
      schema: options.schema,
      sharedWorkerUrl: resolvedSharedWorker,
      ...handlers,
    });
  } else {
    bridge = await connectDedicatedWorker({
      dbName: options.dbName,
      schema: options.schema,
      dedicatedWorkerUrl: resolvedDedicatedWorker,
      ...handlers,
    });
    if (fallback === 'broadcast-channel') {
      console.warn(
        '[worker-sync-db] SharedWorker unavailable — using dedicated worker with BroadcastChannel cross-tab relay. ' +
          'Set crossTabFallback: "none" to disable.',
      );
    } else {
      console.warn(
        '[worker-sync-db] SharedWorker unavailable — using dedicated worker; cross-tab live updates are disabled ' +
          '(crossTabFallback: "none"). Enable crossTabFallback: "broadcast-channel" or "auto" for BroadcastChannel relay.',
      );
    }
  }

  return createClientFromBridge(bridge, {
    dbName: options.dbName,
    collections: Object.keys(options.schema),
    workerMode: resolvedMode,
    crossTabFallback: fallback,
  });
}

function createClientFromBridge<S extends CollectionSchema>(
  bridge: PortBridge,
  meta: {
    dbName: string;
    collections: string[];
    workerMode: 'shared' | 'dedicated';
    crossTabFallback: 'none' | 'broadcast-channel';
  },
): DatabaseClient<S> {
  type Subscription = {
    listener: (event: ChangeEvent<InferDoc<S, string>>) => void;
    filter?: QueryFilter;
  };
  const localSubscriptions = new Map<string, Set<Subscription>>();

  const deliverLocal = (payload: ChangeEventPayload) => {
    const listeners = localSubscriptions.get(payload.collection);
    if (!listeners) return;
    const changeEvent: ChangeEvent<InferDoc<S, string>> = {
      type: payload.type,
      collection: payload.collection,
      doc: payload.doc as InferDoc<S, string> | null,
      id: payload.id,
    };
    for (const { listener, filter } of listeners) {
      if (filter && !matchesFilter(payload, filter)) continue;
      listener(changeEvent);
    }
  };

  const broadcaster =
    meta.crossTabFallback === 'broadcast-channel'
      ? createCrossTabBroadcaster(meta.dbName, deliverLocal)
      : null;

  const transport: CrossTabTransport =
    meta.workerMode === 'shared'
      ? 'shared-worker'
      : broadcaster
        ? 'broadcast-channel'
        : 'none';

  bridge.onEvent((event: WorkerEvent) => {
    if (event.kind !== 'change') return;
    const payload = event as ChangeEventPayload;
    deliverLocal(payload);
    broadcaster?.publish(payload);
  });

  // The relay needs every change this tab's worker makes, not only those in
  // collections this tab happens to watch.
  const relayAll = broadcaster !== null;
  const sentSubscriptions = new Map<string, string>();

  /** Tell the worker the narrowest subscription that covers all listeners. */
  const updateWorkerSubscription = (collection: string) => {
    const subs = [...(localSubscriptions.get(collection) ?? [])];
    const wanted = relayAll || subs.length > 0;
    const first = subs[0]?.filter;
    const shared =
      !relayAll &&
      first !== undefined &&
      subs.every(
        ({ filter }) =>
          filter?.field === first.field && Object.is(filter.value, first.value),
      );
    const filter = shared ? first : undefined;
    const sent = sentSubscriptions.get(collection);
    if (!wanted) {
      if (sent === undefined) return;
      sentSubscriptions.delete(collection);
      bridge
        .call({ type: 'unsubscribe', collection })
        .catch(() => undefined);
      return;
    }
    const key = filter ? `${typeof filter.value}:${filter.field}=${String(filter.value)}` : '*';
    if (sent === key) return;
    sentSubscriptions.set(collection, key);
    bridge
      .call({ type: 'subscribe', collection, filter })
      .catch(() => undefined);
  };

  if (relayAll) {
    for (const collection of meta.collections) {
      updateWorkerSubscription(collection);
    }
  }

  return {
    getWorkerMode() {
      return meta.workerMode;
    },

    getCrossTabTransport() {
      return transport;
    },

    async get(collection, id) {
      return bridge.call({
        type: 'get',
        collection,
        id,
      }) as Promise<InferDoc<S, typeof collection> | null>;
    },

    async put(collection, doc) {
      return bridge.call({
        type: 'put',
        collection,
        doc: doc as Record<string, unknown> & { id: string },
      }) as Promise<InferDoc<S, typeof collection>>;
    },

    async putMany(collection, docs) {
      return bridge.call({
        type: 'putMany',
        collection,
        docs,
      }) as Promise<InferDoc<S, typeof collection>[]>;
    },

    async delete(collection, id) {
      return bridge.call({
        type: 'delete',
        collection,
        id,
      }) as Promise<InferDoc<S, typeof collection>>;
    },

    async deleteMany(collection, ids) {
      return bridge.call({
        type: 'deleteMany',
        collection,
        ids,
      }) as Promise<InferDoc<S, typeof collection>[]>;
    },

    async clear(collection) {
      return bridge.call({
        type: 'clear',
        collection,
      }) as Promise<InferDoc<S, typeof collection>[]>;
    },

    async batch(ops) {
      return bridge.call({
        type: 'batch',
        ops,
      }) as Promise<BatchResultItem[]>;
    },

    async query(collection, opts = {}) {
      const { filter, orderBy, limit, ...idbOpts } = opts;
      const deferLimit = Boolean(filter || orderBy);
      const rows = (await bridge.call({
        type: 'query',
        collection,
        index: idbOpts.index,
        range: idbOpts.range,
        limit: deferLimit ? undefined : limit,
        includeDeleted: idbOpts.includeDeleted,
      })) as Array<InferDoc<S, typeof collection> & Record<string, unknown>>;

      if (!filter && !orderBy) {
        return rows as InferDoc<S, typeof collection>[];
      }
      return applyClientQueryOptions(rows, {
        filter,
        orderBy,
        limit,
      }) as InferDoc<S, typeof collection>[];
    },

    async count(collection, opts = {}) {
      return bridge.call({
        type: 'count',
        collection,
        index: opts.index,
        range: opts.range,
        includeDeleted: opts.includeDeleted,
      }) as Promise<number>;
    },

    subscribe(collection, listener, filter) {
      const subscription: Subscription = {
        listener: listener as Subscription['listener'],
        filter,
      };
      const subs = localSubscriptions.get(collection) ?? new Set();
      localSubscriptions.set(collection, subs.add(subscription));
      updateWorkerSubscription(collection);

      return () => {
        if (!subs.delete(subscription)) return;
        updateWorkerSubscription(collection);
      };
    },

    async syncNow() {
      return bridge.call({ type: 'syncNow' }) as Promise<SyncStatus>;
    },

    async getSyncStatus() {
      return bridge.call({ type: 'getSyncStatus' }) as Promise<SyncStatus>;
    },

    async getPendingOps() {
      return bridge.call({ type: 'getPendingOps' }) as Promise<PendingOp[]>;
    },

    async discardPendingOps(opIds) {
      return bridge.call({
        type: 'discardPendingOps',
        opIds,
      }) as Promise<SyncStatus>;
    },

    async discardFailedOps() {
      return bridge.call({ type: 'discardFailedOps' }) as Promise<SyncStatus>;
    },

    async getDiagnostics() {
      const status = await bridge.call({
        type: 'getSyncStatus',
      }) as SyncStatus;
      return {
        workerMode: meta.workerMode,
        crossTabTransport: transport,
        queueDepth: status.pending,
        pending: status.pending,
        lastSyncAt: status.lastSyncAt,
        lastError: status.lastError,
        nextSyncAt: status.nextSyncAt,
        online: status.online,
        paused: status.paused,
      } satisfies DatabaseDiagnostics;
    },

    async purgeDeleted({ olderThanMs = 0 } = {}) {
      return bridge.call({
        type: 'purgeDeleted',
        olderThanMs,
      }) as Promise<number>;
    },

    async pauseSync() {
      return bridge.call({ type: 'pauseSync' }) as Promise<SyncStatus>;
    },

    async resumeSync() {
      return bridge.call({ type: 'resumeSync' }) as Promise<SyncStatus>;
    },

    onSyncStatusChange(listener) {
      return bridge.onEvent((event) => {
        if (event.kind === 'syncStatus') {
          listener(event.status);
        }
      });
    },

    close() {
      broadcaster?.close();
      // bridge.close() rejects in-flight calls, including this one.
      bridge.call({ type: 'disconnect' }).catch(() => undefined);
      bridge.close();
    },
  };
}
