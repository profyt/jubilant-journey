import type { DocumentMeta } from '../shared/meta.js';

export interface PendingOp {
  opId: string;
  collection: string;
  doc: DocumentMeta & Record<string, unknown>;
  kind: 'put' | 'delete';
  /**
   * Revision this edit was based on, or null for a new document. Servers may
   * use it to detect concurrent edits.
   */
  base?: { version: number; updatedAt: number } | null;
  /** Write order on this device. Absent on ops queued before this field existed. */
  seq?: number;
  /**
   * Set when the server reported a push conflict for this op.
   * Cleared when the op is discarded or successfully applied later.
   */
  failedReason?: string;
}

export interface RemoteChange {
  collection: string;
  doc: DocumentMeta & Record<string, unknown>;
  kind: 'put' | 'delete';
}

/**
 * Inspect-only conflict / LWW notification. Default strategy remains
 * last-write-wins — this hook does **not** change merge behaviour.
 * To “resolve”, the app can `put` again after inspecting.
 */
export type Conflict =
  | {
      /** Server rejected or reported a push op conflict. */
      kind: 'push';
      opId: string;
      reason: string;
    }
  | {
      /**
       * Pull applied LWW against an existing local doc.
       * - `local-wins`: remote discarded (local newer / tie on version)
       * - `remote-applied`: remote overwrote local
       */
      kind: 'lww';
      collection: string;
      id: string;
      outcome: 'local-wins' | 'remote-applied';
      local: DocumentMeta & Record<string, unknown>;
      remote: DocumentMeta & Record<string, unknown>;
      reason: string;
    };

export interface SyncStatus {
  pending: number;
  /** Pending ops that previously received a push conflict (`failedReason`). */
  failed: number;
  lastSyncAt: number | null;
  lastError: string | null;
  online: boolean;
  /** When the next debounced / backoff sync will run (epoch ms), or null. */
  nextSyncAt: number | null;
  /** User pause — auto-sync (debounce/backoff) is suspended. `syncNow()` still runs. */
  paused: boolean;
}

export interface SyncSchedulerOptions {
  /** Debounce after mutations before auto-sync. Default 300. */
  debounceMs?: number;
  /** Initial backoff after a failed sync. Default 1000. */
  baseBackoffMs?: number;
  /** Cap for exponential backoff. Default 30000. */
  maxBackoffMs?: number;
}

export interface SyncOptions extends SyncSchedulerOptions {
  /** Most ops sent in one `push`. Default 100. */
  pushBatchSize?: number;
  /**
   * Send only the latest pending op per document. Default true. Turn off when
   * the server needs every intermediate edit.
   */
  coalesce?: boolean;
  /**
   * Remove deleted documents from this device once they are synced and older
   * than this. Off by default: they stay readable with `includeDeleted`.
   */
  tombstoneTtlMs?: number;
}

type StoredDoc = DocumentMeta & Record<string, unknown>;

export interface EditConflict {
  collection: string;
  id: string;
  /** This device's version, with edits the server has not accepted yet. */
  local: StoredDoc;
  /** The server's version. Either side may have `_deleted: true`. */
  remote: StoredDoc;
}

/** Keep one side, or return the merged document. */
export type ConflictResolution = 'local' | 'remote' | Record<string, unknown>;

export type ResolveConflict = (
  conflict: EditConflict,
) => ConflictResolution | Promise<ConflictResolution>;

export interface PullResult {
  changes: RemoteChange[];
  nextCursor: string | null;
  /** More changes are ready: pull again with `nextCursor` right away. */
  hasMore?: boolean;
}

export interface PushResult {
  applied: string[];
  /** Server-reported push conflicts (`onConflict` adds `kind: 'push'`). */
  conflicts?: Array<{ opId: string; reason: string }>;
}

export interface RemoteSyncAdapter {
  pull(cursor: string | null): Promise<PullResult>;
  push(ops: PendingOp[]): Promise<PushResult>;
  /**
   * Listen for "something changed" signals (SSE, WebSocket, push) and call
   * `onChange` to sync soon. Runs in one tab only. Returns an unsubscribe.
   */
  subscribe?(onChange: () => void): () => void;
}

export interface FetchSyncConfig {
  pullUrl: string;
  pushUrl: string;
  headers?: Record<string, string>;
  /**
   * Fresh headers for each request, e.g. a short-lived token. After a 401 it is
   * called once more with `unauthorized: true` and the request is repeated.
   */
  getHeaders?: (context: {
    unauthorized: boolean;
  }) => Record<string, string> | Promise<Record<string, string>>;
  /** Server-sent events endpoint; every event triggers a sync. */
  eventsUrl?: string;
}
