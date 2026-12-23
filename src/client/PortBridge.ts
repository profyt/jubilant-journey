import { DatabaseError } from '../shared/errors.js';
import type {
  PortMessage,
  SyncDelegateRequest,
  SyncDelegateResponse,
  WorkerEvent,
  WorkerRequest,
  WorkerRequestInput,
  WorkerResponse,
} from '../shared/protocol.js';
import { createRequestId, isWorkerEvent, isWorkerResponse } from '../shared/protocol.js';
import type {
  Conflict,
  FetchSyncConfig,
  RemoteSyncAdapter,
  ResolveConflict,
} from '../sync/RemoteSyncAdapter.js';

export type EventListener = (event: WorkerEvent) => void;

export type OnConflictHandler = (conflict: Conflict) => void;

export interface PortBridgeOptions {
  timeoutMs?: number;
  remote?: RemoteSyncAdapter;
  getHeaders?: FetchSyncConfig['getHeaders'];
  resolveConflict?: ResolveConflict;
  onConflict?: OnConflictHandler;
}

const MAX_RESTART_RETRIES = 3;

export class PortBridge {
  private readonly pending = new Map<
    string,
    {
      resolve: (data: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly eventListeners = new Set<EventListener>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;
  private connectRequest: WorkerRequestInput | null = null;
  private readonly subscriptions = new Map<string, WorkerRequestInput>();
  private greeted = false;
  private paused = false;
  private reconnecting: Promise<void> | null = null;
  private readonly timeoutMs: number;
  private readonly handlers: PortBridgeOptions;
  private stopListening: (() => void) | null = null;

  constructor(
    private port: MessagePort,
    options: PortBridgeOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.handlers = options;
    this.port.start();
    this.port.onmessage = (event: MessageEvent<PortMessage>) => {
      void this.handleMessage(event.data);
    };
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  /** Send `connect` and remember it, so the session survives a worker restart. */
  async connect(
    request: Extract<WorkerRequestInput, { type: 'connect' }>,
  ): Promise<void> {
    await this.retryOnRestart(() => this.send(request));
    this.connectRequest = request;
  }

  async call<T = unknown>(
    request: WorkerRequestInput,
    signal?: AbortSignal,
  ): Promise<T> {
    if (request.type === 'subscribe') {
      this.subscriptions.set(request.collection, request);
    } else if (request.type === 'unsubscribe') {
      this.subscriptions.delete(request.collection);
    }

    try {
      return await this.send<T>(request, signal);
    } catch (err) {
      if (
        !this.connectRequest ||
        request.type === 'disconnect' ||
        !this.isRestartError(err)
      ) {
        throw err;
      }
      return this.retryOnRestart(async () => {
        await this.reconnect();
        return this.send<T>(request, signal);
      });
    }
  }

  private isRestartError(err: unknown): boolean {
    return (
      !this.closed && err instanceof DatabaseError && err.code === 'NotConnected'
    );
  }

  private async retryOnRestart<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (err) {
        if (attempt >= MAX_RESTART_RETRIES || !this.isRestartError(err)) {
          throw err;
        }
      }
    }
  }

  /**
   * Browsers may restart a SharedWorker when the tab hosting it closes (WebKit
   * does). Ports survive, worker state does not: restore this tab's part of it.
   */
  private reconnect(): Promise<void> {
    if (!this.connectRequest) return Promise.resolve();
    const connect = this.connectRequest;
    const paused = this.paused;
    this.reconnecting ??= this.retryOnRestart(async () => {
      await this.send(connect);
      for (const subscription of [...this.subscriptions.values()]) {
        await this.send(subscription);
      }
      // resumeSync also schedules whatever the old worker had not pushed yet.
      await this.send({ type: paused ? 'pauseSync' : 'resumeSync' });
    }).finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  private async send<T = unknown>(
    request: WorkerRequestInput,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed) {
      throw new DatabaseError({ code: 'NotConnected', message: 'Port closed' });
    }

    const requestId = createRequestId();
    const fullRequest = { ...request, requestId } as WorkerRequest;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new DatabaseError({ code: 'Timeout', message: 'Request timed out' }));
      }, this.timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new DatabaseError({ code: 'InvalidRequest', message: 'Aborted' }));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(requestId, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });

      this.port.postMessage(fullRequest);
    });
  }

  close(): void {
    this.closed = true;
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new DatabaseError({ code: 'NotConnected', message: 'Port closed' }));
    }
    this.pending.clear();
    this.eventListeners.clear();
    this.listenForRemoteChanges(false);
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
    try {
      this.port.close();
    } catch {
      // port may already be closed
    }
  }

  private async handleMessage(data: PortMessage): Promise<void> {
    if (isWorkerResponse(data)) {
      this.handleResponse(data);
      return;
    }

    if (isWorkerEvent(data)) {
      if (data.kind === 'hello') {
        if (this.greeted && !this.closed) {
          this.listenForRemoteChanges(false); // the new worker picks a leader
          this.failLostRequests();
          this.reconnect().catch(() => undefined); // the next call retries
        }
        this.greeted = true;
        return;
      }
      if (data.kind === 'syncStatus') {
        this.paused = data.status.paused;
      }
      if (data.kind === 'sync:live') {
        this.listenForRemoteChanges(data.active);
        return;
      }
      if (isSyncDelegateRequest(data)) {
        await this.handleSyncDelegate(data);
        return;
      }
      if (data.kind === 'conflict') {
        this.handlers.onConflict?.(data.conflict);
      }
      for (const listener of this.eventListeners) {
        listener(data);
      }
    }
  }

  /**
   * Requests sent to the previous worker may never be answered. Fail them now
   * so `call` resends them. If the old worker ran a write but died before
   * replying, that write is applied twice with the same content.
   */
  private failLostRequests(): void {
    for (const [requestId, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      this.pending.delete(requestId);
      waiter.reject(
        new DatabaseError({ code: 'NotConnected', message: 'Worker restarted' }),
      );
    }
  }

  private handleResponse(response: WorkerResponse): void {
    const waiter = this.pending.get(response.requestId);
    if (!waiter) return;

    clearTimeout(waiter.timer);
    this.pending.delete(response.requestId);

    if (!response.ok) {
      waiter.reject(new DatabaseError(response.error));
      return;
    }

    waiter.resolve(response.data);
  }

  /** Only the leader tab listens, so the server gets one subscription. */
  private listenForRemoteChanges(active: boolean): void {
    this.stopListening?.();
    this.stopListening = null;
    const { remote } = this.handlers;
    if (!active || !remote?.subscribe) return;
    const onChange = () => {
      this.call({ type: 'remoteChanged' }).catch(() => undefined);
    };
    this.stopListening = remote.subscribe(onChange);
    onChange(); // changes may have been missed while nobody listened
  }

  private async handleSyncDelegate(
    request: SyncDelegateRequest,
  ): Promise<void> {
    try {
      this.port.postMessage(await this.runDelegate(request));
    } catch (err) {
      this.sendSyncError(
        request,
        err instanceof Error ? err.message : 'Sync delegate failed',
      );
    }
  }

  private async runDelegate(
    request: SyncDelegateRequest,
  ): Promise<SyncDelegateResponse> {
    const { requestId } = request;
    const { remote, getHeaders, resolveConflict } = this.handlers;
    switch (request.kind) {
      case 'sync:pull': {
        if (!remote) break;
        const { changes, nextCursor, hasMore } = await remote.pull(
          request.cursor,
        );
        return {
          kind: 'sync:pull:result',
          requestId,
          changes,
          nextCursor,
          hasMore,
        };
      }
      case 'sync:push': {
        if (!remote) break;
        // Conflicts are delivered via worker `conflict` events (RemoteSync.emitConflict).
        const { applied, conflicts } = await remote.push(request.ops);
        return { kind: 'sync:push:result', requestId, applied, conflicts };
      }
      case 'sync:headers': {
        if (!getHeaders) break;
        const headers = await getHeaders({
          unauthorized: request.unauthorized,
        });
        return { kind: 'sync:headers:result', requestId, headers };
      }
      case 'sync:resolve': {
        if (!resolveConflict) break;
        const resolution = await resolveConflict(request.conflict);
        return { kind: 'sync:resolve:result', requestId, resolution };
      }
    }
    throw new Error(`This tab has no handler for ${request.kind}`);
  }

  private sendSyncError(request: SyncDelegateRequest, message: string): void {
    this.port.postMessage({
      kind: 'sync:error',
      requestId: request.requestId,
      message,
    } satisfies SyncDelegateResponse);
  }
}

function isSyncDelegateRequest(event: WorkerEvent): event is SyncDelegateRequest {
  return (
    event.kind === 'sync:pull' ||
    event.kind === 'sync:push' ||
    event.kind === 'sync:headers' ||
    event.kind === 'sync:resolve'
  );
}
