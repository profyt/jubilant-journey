import type { DbError } from './errors.js';
import type { DocumentMeta } from './meta.js';
import type { CollectionSchema, IDBKeyRangeInit } from './schema.js';
import type {
  ConflictResolution,
  EditConflict,
  PendingOp,
  RemoteChange,
  SyncOptions,
  SyncStatus,
} from '../sync/RemoteSyncAdapter.js';

export type QueryFilter = {
  field: string;
  value: unknown;
};

/** Filtered subscriptions receive matching puts only; deletes carry no doc. */
export function matchesFilter(
  event: Pick<ChangeEventPayload, 'type' | 'doc'>,
  filter: QueryFilter,
): boolean {
  if (event.type === 'delete' || !event.doc) return false;
  return event.doc[filter.field] === filter.value;
}

export type SyncConfig =
  | { kind: 'delegate' }
  | {
      kind: 'fetch';
      pullUrl: string;
      pushUrl: string;
      headers?: Record<string, string>;
      eventsUrl?: string;
      /** Ask a tab for headers before each request. */
      dynamicHeaders?: boolean;
    };

/**
 * One write inside `batch()` — put / putMany / soft-delete / clear across
 * collections in a single IndexedDB transaction.
 */
export type BatchOp =
  | {
      type: 'put';
      collection: string;
      doc: Record<string, unknown> & { id: string };
    }
  | {
      type: 'putMany';
      collection: string;
      docs: Array<Record<string, unknown> & { id: string }>;
    }
  | { type: 'delete'; collection: string; id: string }
  | { type: 'clear'; collection: string };

/** Applied op result from `batch()` (skipped deletes are omitted). */
export type BatchResultItem = {
  type: 'put' | 'delete';
  collection: string;
  id: string;
  doc: DocumentMeta & Record<string, unknown>;
};

export type WorkerRequest = {
  requestId: string;
} & (
  | {
      type: 'connect';
      dbName: string;
      schema: CollectionSchema;
      syncCapable?: boolean;
      sync?: SyncConfig;
      syncOptions?: SyncOptions;
      /** This tab has a `resolveConflict` handler. */
      resolvesConflicts?: boolean;
      /** Web Lock held by the tab; the worker acquires it once the tab is gone. */
      lockName?: string;
    }
  | { type: 'disconnect' }
  | { type: 'get'; collection: string; id: string }
  | {
      type: 'query';
      collection: string;
      index?: string;
      range?: IDBKeyRangeInit;
      limit?: number;
      includeDeleted?: boolean;
    }
  | {
      type: 'count';
      collection: string;
      index?: string;
      range?: IDBKeyRangeInit;
      includeDeleted?: boolean;
    }
  | { type: 'put'; collection: string; doc: Record<string, unknown> & { id: string } }
  | { type: 'delete'; collection: string; id: string }
  | {
      type: 'putMany';
      collection: string;
      docs: Array<Record<string, unknown> & { id: string }>;
    }
  | { type: 'deleteMany'; collection: string; ids: string[] }
  | { type: 'clear'; collection: string }
  | { type: 'batch'; ops: BatchOp[] }
  | { type: 'subscribe'; collection: string; filter?: QueryFilter }
  | { type: 'unsubscribe'; collection: string }
  | { type: 'syncNow' }
  | { type: 'getSyncStatus' }
  | { type: 'getPendingOps' }
  | { type: 'discardPendingOps'; opIds?: string[] }
  | { type: 'discardFailedOps' }
  | { type: 'pauseSync' }
  | { type: 'remoteChanged' }
  | { type: 'purgeDeleted'; olderThanMs: number }
  | { type: 'resumeSync' }
);

export type WorkerResponse =
  | { kind: 'response'; requestId: string; ok: true; data: unknown }
  | { kind: 'response'; requestId: string; ok: false; error: DbError };

export type ConnectResult = {
  clientId: string;
  isSyncLeader: boolean;
};

export type ChangeEventPayload = {
  kind: 'change';
  collection: string;
  type: 'put' | 'delete';
  doc: (DocumentMeta & Record<string, unknown>) | null;
  id: string;
};

export type SyncStatusEventPayload = {
  kind: 'syncStatus';
  status: SyncStatus;
};

/** Push or LWW inspect conflict (worker → tabs). */
export type ConflictEventPayload = {
  kind: 'conflict';
  conflict: import('../sync/RemoteSyncAdapter.js').Conflict;
};

/** First message on a port. A second one means the worker was restarted. */
export type HelloEventPayload = { kind: 'hello' };

export type SyncDelegateRequest =
  | { kind: 'sync:pull'; requestId: string; cursor: string | null }
  | { kind: 'sync:push'; requestId: string; ops: PendingOp[] }
  | { kind: 'sync:headers'; requestId: string; unauthorized: boolean }
  | { kind: 'sync:resolve'; requestId: string; conflict: EditConflict };

/** Tells a tab to start or stop listening for remote change signals. */
export type SyncLiveEvent = { kind: 'sync:live'; active: boolean };

export type SyncDelegateResponse =
  | {
      kind: 'sync:pull:result';
      requestId: string;
      changes: RemoteChange[];
      nextCursor: string | null;
      hasMore?: boolean;
    }
  | {
      kind: 'sync:push:result';
      requestId: string;
      applied: string[];
      conflicts?: Array<{ opId: string; reason: string }>;
    }
  | {
      kind: 'sync:headers:result';
      requestId: string;
      headers: Record<string, string>;
    }
  | {
      kind: 'sync:resolve:result';
      requestId: string;
      resolution: ConflictResolution;
    }
  | { kind: 'sync:error'; requestId: string; message: string };

export type WorkerEvent =
  | ChangeEventPayload
  | SyncStatusEventPayload
  | ConflictEventPayload
  | HelloEventPayload
  | SyncLiveEvent
  | SyncDelegateRequest;

export type PortMessage = WorkerRequest | WorkerResponse | WorkerEvent | SyncDelegateResponse;

export function isWorkerRequest(msg: PortMessage): msg is WorkerRequest {
  return 'requestId' in msg && 'type' in msg;
}

export function isWorkerResponse(msg: PortMessage): msg is WorkerResponse {
  return 'kind' in msg && (msg as WorkerResponse).kind === 'response';
}

export function isSyncDelegateResponse(
  msg: PortMessage,
): msg is SyncDelegateResponse {
  if (!('kind' in msg)) return false;
  return msg.kind === 'sync:error' || msg.kind.endsWith(':result');
}

export function isWorkerEvent(msg: PortMessage): msg is WorkerEvent {
  return (
    'kind' in msg && msg.kind !== 'response' && !isSyncDelegateResponse(msg)
  );
}

export function isConflictEvent(
  msg: PortMessage,
): msg is ConflictEventPayload {
  return (
    typeof msg === 'object' &&
    msg !== null &&
    'kind' in msg &&
    (msg as { kind: string }).kind === 'conflict'
  );
}

export function createRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

export type WorkerRequestInput = {
  [T in WorkerRequest['type']]: Omit<
    Extract<WorkerRequest, { type: T }>,
    'requestId'
  >;
}[WorkerRequest['type']];
