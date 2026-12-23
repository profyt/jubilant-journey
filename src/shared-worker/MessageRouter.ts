import { dbError } from '../shared/errors.js';
import type {
  ConnectResult,
  PortMessage,
  WorkerRequest,
  WorkerResponse,
} from '../shared/protocol.js';
import {
  isSyncDelegateResponse,
  isWorkerRequest,
  isWorkerResponse,
} from '../shared/protocol.js';
import { describeSchemaChange } from '../shared/schema.js';
import type { ClientRegistry } from './ClientRegistry.js';
import type { DbEngine } from './DbEngine.js';
import type { RemoteSync } from './RemoteSync.js';

export class MessageRouter {
  private initialized = false;
  private dbName: string | null = null;
  /** Clients that sent `connect` to this worker instance. */
  private readonly connected = new Set<string>();

  constructor(
    private readonly db: DbEngine,
    private readonly registry: ClientRegistry,
    private readonly remoteSync: RemoteSync,
  ) {}

  attach(port: MessagePort): void {
    port.start();
    const clientId = this.registry.register(port, { syncCapable: false });

    port.onmessage = (event: MessageEvent<PortMessage>) => {
      void this.handleMessage(clientId, port, event.data);
    };
    port.postMessage({ kind: 'hello' });
  }

  private async handleMessage(
    clientId: string,
    port: MessagePort,
    data: PortMessage,
  ): Promise<void> {
    if (isWorkerResponse(data)) {
      return;
    }

    if (isSyncDelegateResponse(data)) {
      this.remoteSync.handleDelegateResponse(data);
      return;
    }

    if (!isWorkerRequest(data)) {
      return;
    }

    const request = data as WorkerRequest;
    try {
      const response = await this.dispatch(clientId, request);
      port.postMessage(response satisfies WorkerResponse);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === 'object' &&
              err !== null &&
              'message' in err
            ? String((err as { message: string }).message)
            : 'Unknown error';
      const code =
        typeof err === 'object' &&
        err !== null &&
        'code' in err
          ? (err as { code: import('../shared/errors.js').DbErrorCode }).code
          : 'StorageError';
      port.postMessage({
        kind: 'response',
        requestId: request.requestId,
        ok: false,
        error: dbError(code, message),
      } satisfies WorkerResponse);
    }
  }

  private async dispatch(
    clientId: string,
    request: WorkerRequest,
  ): Promise<WorkerResponse> {
    const { requestId } = request;

    if (request.type !== 'connect' && !this.connected.has(clientId)) {
      return this.fail(requestId, 'NotConnected', 'Client is not connected');
    }

    switch (request.type) {
      case 'connect': {
        if (this.initialized && this.dbName !== request.dbName) {
          return this.fail(requestId, 'SchemaMismatch', 'Database name mismatch');
        }

        const existingSchema = this.db.getSchema();
        if (existingSchema) {
          const change = describeSchemaChange(existingSchema, request.schema);
          if (change.kind === 'incompatible') {
            return this.fail(
              requestId,
              'SchemaMismatch',
              `Incompatible schema change: ${change.detail}`,
            );
          }
          // identical | compatible → init (no-op or IDB upgrade)
        }

        await this.db.init(request.dbName, request.schema);
        this.dbName = request.dbName;
        this.initialized = true;
        this.connected.add(clientId);

        const client = this.registry.get(clientId);
        if (client && request.syncCapable) {
          client.syncCapable = true;
          if (!this.registry.getSyncLeader()) {
            this.registry.claimSyncLeader(clientId);
          }
        }

        if (request.lockName) {
          this.watchPresence(clientId, request.lockName);
        }

        if (request.syncOptions) {
          this.remoteSync.setSchedulerOptions(request.syncOptions);
        }
        if (request.resolvesConflicts) {
          this.remoteSync.setResolvesConflicts(true);
        }
        if (request.sync) {
          this.remoteSync.setConfig(request.sync);
        }

        await this.remoteSync.refreshPendingCount();
        if (this.remoteSync.getStatus().pending > 0) {
          // Left over from a previous session.
          this.remoteSync.scheduleSync();
        }
        void this.remoteSync.purgeTombstones().catch(() => undefined);

        const result: ConnectResult = {
          clientId,
          isSyncLeader: this.registry.getSyncLeader()?.clientId === clientId,
        };

        return {
          kind: 'response',
          requestId,
          ok: true,
          data: result,
        };
      }

      case 'disconnect': {
        this.dropClient(clientId);
        return { kind: 'response', requestId, ok: true, data: null };
      }

      case 'get': {
        const doc = await this.db.get(request.collection, request.id);
        return { kind: 'response', requestId, ok: true, data: doc };
      }

      case 'query': {
        const docs = await this.db.query({
          collection: request.collection,
          index: request.index,
          range: request.range,
          limit: request.limit,
          includeDeleted: request.includeDeleted,
        });
        return { kind: 'response', requestId, ok: true, data: docs };
      }

      case 'count': {
        const n = await this.db.count({
          collection: request.collection,
          index: request.index,
          range: request.range,
          includeDeleted: request.includeDeleted,
        });
        return { kind: 'response', requestId, ok: true, data: n };
      }

      case 'put': {
        const enqueueSync = this.remoteSync.hasConfig();
        const { doc } = await this.db.put(request.collection, request.doc, {
          enqueueSync,
        });
        this.registry.broadcastChange({
          collection: request.collection,
          type: 'put',
          doc,
          id: doc.id,
        });
        if (enqueueSync) {
          await this.remoteSync.refreshPendingCount();
          this.remoteSync.scheduleSync();
        }
        return { kind: 'response', requestId, ok: true, data: doc };
      }

      case 'delete': {
        const enqueueSync = this.remoteSync.hasConfig();
        const result = await this.db.delete(request.collection, request.id, {
          enqueueSync,
        });
        if (!result) {
          return this.fail(requestId, 'NotFound', 'Document not found');
        }
        this.registry.broadcastChange({
          collection: request.collection,
          type: 'delete',
          doc: null,
          id: request.id,
        });
        if (enqueueSync) {
          await this.remoteSync.refreshPendingCount();
          this.remoteSync.scheduleSync();
        }
        return { kind: 'response', requestId, ok: true, data: result.doc };
      }

      case 'putMany': {
        const enqueueSync = this.remoteSync.hasConfig();
        const results = await this.db.putMany(
          request.collection,
          request.docs,
          { enqueueSync },
        );
        for (const { doc } of results) {
          this.registry.broadcastChange({
            collection: request.collection,
            type: 'put',
            doc,
            id: doc.id,
          });
        }
        if (enqueueSync && results.length > 0) {
          await this.remoteSync.refreshPendingCount();
          this.remoteSync.scheduleSync();
        }
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: results.map((r) => r.doc),
        };
      }

      case 'deleteMany': {
        const enqueueSync = this.remoteSync.hasConfig();
        const results = await this.db.deleteMany(
          request.collection,
          request.ids,
          { enqueueSync },
        );
        for (const { doc } of results) {
          this.registry.broadcastChange({
            collection: request.collection,
            type: 'delete',
            doc: null,
            id: doc.id,
          });
        }
        if (enqueueSync && results.length > 0) {
          await this.remoteSync.refreshPendingCount();
          this.remoteSync.scheduleSync();
        }
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: results.map((r) => r.doc),
        };
      }

      case 'clear': {
        const enqueueSync = this.remoteSync.hasConfig();
        const results = await this.db.clear(request.collection, {
          enqueueSync,
        });
        for (const { doc } of results) {
          this.registry.broadcastChange({
            collection: request.collection,
            type: 'delete',
            doc: null,
            id: doc.id,
          });
        }
        if (enqueueSync && results.length > 0) {
          await this.remoteSync.refreshPendingCount();
          this.remoteSync.scheduleSync();
        }
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: results.map((r) => r.doc),
        };
      }

      case 'batch': {
        const enqueueSync = this.remoteSync.hasConfig();
        const results = await this.db.batch(request.ops, { enqueueSync });
        for (const item of results) {
          this.registry.broadcastChange({
            collection: item.collection,
            type: item.type,
            doc: item.type === 'put' ? item.doc : null,
            id: item.id,
          });
        }
        if (enqueueSync && results.length > 0) {
          await this.remoteSync.refreshPendingCount();
          this.remoteSync.scheduleSync();
        }
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: results.map(({ type, collection, id, doc }) => ({
            type,
            collection,
            id,
            doc,
          })),
        };
      }

      case 'subscribe': {
        this.registry.subscribe(clientId, request.collection, request.filter);
        return { kind: 'response', requestId, ok: true, data: null };
      }

      case 'unsubscribe': {
        this.registry.unsubscribe(clientId, request.collection);
        return { kind: 'response', requestId, ok: true, data: null };
      }

      case 'syncNow': {
        const status = await this.remoteSync.syncNow();
        return { kind: 'response', requestId, ok: true, data: status };
      }

      case 'getSyncStatus': {
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: this.remoteSync.getStatus(),
        };
      }

      case 'getPendingOps': {
        const ops = await this.remoteSync.getPendingOps();
        return { kind: 'response', requestId, ok: true, data: ops };
      }

      case 'discardPendingOps': {
        const status = await this.remoteSync.discardPendingOps(request.opIds);
        return { kind: 'response', requestId, ok: true, data: status };
      }

      case 'discardFailedOps': {
        const status = await this.remoteSync.discardFailedOps();
        return { kind: 'response', requestId, ok: true, data: status };
      }

      case 'remoteChanged': {
        this.remoteSync.remoteChanged();
        return { kind: 'response', requestId, ok: true, data: null };
      }

      case 'purgeDeleted': {
        const purged = await this.db.purgeDeleted(request.olderThanMs);
        return { kind: 'response', requestId, ok: true, data: purged };
      }

      case 'pauseSync': {
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: this.remoteSync.pauseSync(),
        };
      }

      case 'resumeSync': {
        return {
          kind: 'response',
          requestId,
          ok: true,
          data: this.remoteSync.resumeSync(),
        };
      }

      default: {
        return this.fail(requestId, 'InvalidRequest', 'Unknown request type');
      }
    }
  }

  private dropClient(clientId: string): void {
    this.connected.delete(clientId);
    this.registry.unregister(clientId);
    this.remoteSync.handleClientGone(clientId);
  }

  /** The lock is granted to us only after the tab closed or crashed. */
  private watchPresence(clientId: string, lockName: string): void {
    if (typeof navigator === 'undefined' || !navigator.locks) return;
    navigator.locks
      .request(lockName, () => this.dropClient(clientId))
      .catch(() => undefined);
  }

  private fail(
    requestId: string,
    code: import('../shared/errors.js').DbErrorCode,
    message: string,
  ): WorkerResponse {
    return {
      kind: 'response',
      requestId,
      ok: false,
      error: dbError(code, message),
    };
  }
}
