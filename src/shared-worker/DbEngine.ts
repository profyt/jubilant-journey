import { openDB, unwrap, type IDBPDatabase } from 'idb';
import { dbError } from '../shared/errors.js';
import type { DocumentMeta } from '../shared/meta.js';
import { withMeta, withSoftDelete } from '../shared/meta.js';
import {
  computeSchemaVersion,
  mergeSchemas,
  toIDBKeyRange,
  type CollectionSchema,
  type IDBKeyRangeInit,
} from '../shared/schema.js';
import type { BatchOp } from '../shared/protocol.js';
import type {
  ConflictResolution,
  PendingOp,
} from '../sync/RemoteSyncAdapter.js';

export interface WriteOptions {
  /** When false, skip sync_queue (local-only DB). Default true. */
  enqueueSync?: boolean;
}

const META_STORE = '_meta';
const SYNC_QUEUE_STORE = 'sync_queue';
const QUEUE_DOC_INDEX = 'byDoc';
const CURSOR_KEY = 'sync_cursor';
const OP_SEQ_KEY = 'op_seq';
const MAX_OPEN_ATTEMPTS = 10;

type AppDB = IDBPDatabase<Record<string, unknown>>;
type StoredDoc = DocumentMeta & Record<string, unknown>;

function createOp(
  kind: PendingOp['kind'],
  collection: string,
  doc: StoredDoc,
  existing: StoredDoc | null | undefined,
): PendingOp {
  return {
    opId: crypto.randomUUID(),
    collection,
    doc,
    kind,
    base: existing ? revisionOf(existing) : null,
  };
}

function revisionOf(doc: DocumentMeta): { version: number; updatedAt: number } {
  return { version: doc._version, updatedAt: doc._updatedAt };
}

function sameRevision(a: DocumentMeta, b: DocumentMeta): boolean {
  return a._version === b._version && a._updatedAt === b._updatedAt;
}

interface WritableStore {
  get(key: string): Promise<unknown>;
  put(value: unknown): Promise<unknown>;
}

/** Ops queued before `seq` existed sort first, by document time. */
function comparePendingOps(a: PendingOp, b: PendingOp): number {
  if (a.seq !== undefined && b.seq !== undefined) return a.seq - b.seq;
  if (a.seq !== undefined) return 1;
  if (b.seq !== undefined) return -1;
  return (
    a.doc._updatedAt - b.doc._updatedAt || a.doc._version - b.doc._version
  );
}

/**
 * True when stores or indexes from `schema` are missing in `db`.
 * Throws `SchemaMismatch` when an existing key path differs.
 */
function needsUpgrade(db: AppDB, schema: CollectionSchema): boolean {
  let missing =
    !db.objectStoreNames.contains(META_STORE) ||
    !db.objectStoreNames.contains(SYNC_QUEUE_STORE) ||
    !db.transaction(SYNC_QUEUE_STORE).store.indexNames.contains(QUEUE_DOC_INDEX);
  for (const [name, def] of Object.entries(schema)) {
    if (!db.objectStoreNames.contains(name)) {
      missing = true;
      continue;
    }
    const store = db.transaction(name).store;
    if (store.keyPath !== def.keyPath) {
      throw dbError(
        'SchemaMismatch',
        `Collection "${name}" is stored with keyPath "${String(store.keyPath)}", schema has "${def.keyPath}"`,
      );
    }
    for (const [indexName, keyPath] of Object.entries(def.indexes ?? {})) {
      if (!store.indexNames.contains(indexName)) {
        missing = true;
      } else if (store.index(indexName).keyPath !== keyPath) {
        throw dbError(
          'SchemaMismatch',
          `Index "${name}.${indexName}" is stored with a different keyPath than "${keyPath}"`,
        );
      }
    }
  }
  return missing;
}

export class DbEngine {
  private db: AppDB | null = null;
  private schema: CollectionSchema | null = null;
  private dbName: string | null = null;

  /** Serializes init / reopen so callers never see a half-open database. */
  private initChain: Promise<void> = Promise.resolve();

  init(dbName: string, schema: CollectionSchema): Promise<void> {
    const run = this.initChain.then(() => this.doInit(dbName, schema));
    this.initChain = run.catch(() => undefined);
    return run;
  }

  private async doInit(
    dbName: string,
    schema: CollectionSchema,
  ): Promise<void> {
    let target = schema;
    if (this.schema && this.dbName === dbName) {
      // Tabs on an older schema share this engine: keep serving the union.
      target = mergeSchemas(this.schema, schema);
      if (this.db && !needsUpgrade(this.db, target)) {
        this.schema = target;
        return;
      }
    }

    if (this.db) {
      this.db.close();
      this.db = null;
    }

    const db = await this.open(dbName, target);
    this.db = db;
    this.dbName = dbName;
    this.schema = target;

    // Persist schema snapshot for diagnostics / future workers.
    await db.put(META_STORE, {
      key: 'schema',
      value: target,
      schemaVersion: computeSchemaVersion(target),
    });
  }

  /**
   * Open at whatever version exists, then bump by one only if stores or indexes
   * are missing. IndexedDB versions must grow, so they cannot be a schema hash.
   */
  private async open(
    dbName: string,
    schema: CollectionSchema,
  ): Promise<AppDB> {
    let version: number | undefined;
    for (let attempt = 0; attempt < MAX_OPEN_ATTEMPTS; attempt++) {
      let db: AppDB;
      try {
        db = await this.openAt(dbName, version, schema);
      } catch (err) {
        // Another tab upgraded first: re-read the current version.
        if ((err as { name?: string } | null)?.name === 'VersionError') {
          version = undefined;
          continue;
        }
        throw err;
      }
      try {
        if (!needsUpgrade(db, schema)) return db;
      } catch (err) {
        db.close();
        throw err;
      }
      version = db.version + 1;
      db.close();
    }
    throw dbError('StorageError', `Could not upgrade database "${dbName}"`);
  }

  private async openAt(
    dbName: string,
    version: number | undefined,
    schema: CollectionSchema,
  ): Promise<AppDB> {
    const db = (await openDB(dbName, version, {
      upgrade(upgradeDb, _oldVersion, _newVersion, transaction) {
        if (!upgradeDb.objectStoreNames.contains(META_STORE)) {
          upgradeDb.createObjectStore(META_STORE, { keyPath: 'key' });
        }
        const queue = upgradeDb.objectStoreNames.contains(SYNC_QUEUE_STORE)
          ? transaction.objectStore(SYNC_QUEUE_STORE)
          : upgradeDb.createObjectStore(SYNC_QUEUE_STORE, { keyPath: 'opId' });
        if (!queue.indexNames.contains(QUEUE_DOC_INDEX)) {
          queue.createIndex(QUEUE_DOC_INDEX, ['collection', 'doc.id']);
        }
        // Additive only: a tab still running an older schema must not be able
        // to drop collections it does not know about.
        for (const [storeName, def] of Object.entries(schema)) {
          const store = upgradeDb.objectStoreNames.contains(storeName)
            ? transaction.objectStore(storeName)
            : upgradeDb.createObjectStore(storeName, { keyPath: def.keyPath });
          for (const [indexName, keyPath] of Object.entries(
            def.indexes ?? {},
          )) {
            if (!store.indexNames.contains(indexName)) {
              store.createIndex(indexName, keyPath);
            }
          }
        }
      },
      blocked() {
        console.warn(
          `[worker-sync-db] Upgrade of "${dbName}" is waiting for another tab to close its connection.`,
        );
      },
      blocking: (_current, _blocked, event) => {
        // Let the other tab upgrade; the next operation reopens the database.
        const connection = event.target as IDBDatabase;
        connection.close();
        if (this.db && unwrap(this.db) === connection) this.db = null;
      },
      terminated: () => {
        this.db = null;
      },
    })) as AppDB;
    return db;
  }

  getName(): string | null {
    return this.dbName;
  }

  getSchema(): CollectionSchema | null {
    return this.schema;
  }

  private async requireDb(): Promise<AppDB> {
    await this.initChain;
    if (!this.db && this.dbName && this.schema) {
      await this.init(this.dbName, this.schema);
    }
    if (!this.db) {
      throw dbError('NotConnected', 'Database not initialized');
    }
    return this.db;
  }

  /** Append ops to the sync queue, numbered in write order, inside `tx`. */
  private async enqueueOps(
    queue: WritableStore,
    meta: WritableStore,
    ops: PendingOp[],
  ): Promise<void> {
    if (ops.length === 0) return;
    const row = (await meta.get(OP_SEQ_KEY)) as { value: number } | undefined;
    let seq = row?.value ?? 0;
    for (const op of ops) {
      op.seq = ++seq;
      await queue.put(op);
    }
    await meta.put({ key: OP_SEQ_KEY, value: seq });
  }

  async get(
    collection: string,
    id: string,
  ): Promise<(DocumentMeta & Record<string, unknown>) | null> {
    const db = await this.requireDb();
    const doc = (await db.get(collection, id)) as
      | (DocumentMeta & Record<string, unknown>)
      | undefined;
    if (!doc || doc._deleted) {
      return null;
    }
    return doc;
  }

  async query(options: {
    collection: string;
    index?: string;
    range?: IDBKeyRangeInit;
    limit?: number;
    includeDeleted?: boolean;
  }): Promise<(DocumentMeta & Record<string, unknown>)[]> {
    const db = await this.requireDb();
    const { collection, index, range, limit, includeDeleted } = options;
    const store = db.transaction(collection).store;
    const source = index ? store.index(index) : store;
    const keyRange = toIDBKeyRange(range);
    const results: (DocumentMeta & Record<string, unknown>)[] = [];
    let count = 0;
    for await (const cursor of source.iterate(keyRange)) {
      const doc = cursor.value as DocumentMeta & Record<string, unknown>;
      if (!includeDeleted && doc._deleted) {
        cursor.continue();
        continue;
      }
      results.push(doc);
      count++;
      if (limit !== undefined && count >= limit) {
        break;
      }
    }
    return results;
  }

  async count(options: {
    collection: string;
    index?: string;
    range?: IDBKeyRangeInit;
    includeDeleted?: boolean;
  }): Promise<number> {
    const db = await this.requireDb();
    const { collection, index, range, includeDeleted } = options;
    const store = db.transaction(collection).store;
    const source = index ? store.index(index) : store;
    const keyRange = toIDBKeyRange(range);

    // Native count includes soft-deleted rows; filter when exclude deleted.
    if (includeDeleted) {
      return source.count(keyRange);
    }

    let n = 0;
    for await (const cursor of source.iterate(keyRange)) {
      const doc = cursor.value as DocumentMeta & Record<string, unknown>;
      if (!doc._deleted) {
        n++;
      }
    }
    return n;
  }

  async put(
    collection: string,
    payload: Record<string, unknown> & { id: string },
    options: WriteOptions = {},
  ): Promise<{
    doc: DocumentMeta & Record<string, unknown>;
    op: PendingOp | null;
  }> {
    const [result] = await this.putMany(collection, [payload], options);
    return result!;
  }

  async delete(
    collection: string,
    id: string,
    options: WriteOptions = {},
  ): Promise<{
    doc: DocumentMeta & Record<string, unknown>;
    op: PendingOp | null;
  } | null> {
    const enqueueSync = options.enqueueSync !== false;
    const db = await this.requireDb();
    const tx = db.transaction(
      enqueueSync ? [collection, SYNC_QUEUE_STORE, META_STORE] : [collection],
      'readwrite',
    );
    const store = tx.objectStore(collection);
    const existing = (await store.get(id)) as
      | (DocumentMeta & Record<string, unknown>)
      | undefined;
    if (!existing) {
      await tx.done;
      return null;
    }
    const doc = withSoftDelete(existing);
    const op: PendingOp | null = enqueueSync
      ? createOp('delete', collection, doc, existing)
      : null;
    await store.put(doc);
    if (op) {
      await this.enqueueOps(
        tx.objectStore(SYNC_QUEUE_STORE),
        tx.objectStore(META_STORE),
        [op],
      );
    }
    await tx.done;

    return { doc, op };
  }

  /**
   * Upsert many docs in one IDB transaction. Returns results in input order.
   */
  async putMany(
    collection: string,
    payloads: Array<Record<string, unknown> & { id: string }>,
    options: WriteOptions = {},
  ): Promise<
    Array<{
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }>
  > {
    if (payloads.length === 0) {
      return [];
    }
    const enqueueSync = options.enqueueSync !== false;
    const db = await this.requireDb();
    const storeNames = enqueueSync
      ? [collection, SYNC_QUEUE_STORE, META_STORE]
      : [collection];
    const tx = db.transaction(storeNames, 'readwrite');
    const store = tx.objectStore(collection);
    const queue = enqueueSync ? tx.objectStore(SYNC_QUEUE_STORE) : null;
    const results: Array<{
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }> = [];

    for (const payload of payloads) {
      const existing = (await store.get(payload.id)) as
        | (DocumentMeta & Record<string, unknown>)
        | undefined;
      const doc = withMeta(payload.id, payload, existing ?? null);
      const op: PendingOp | null =
        enqueueSync && queue
          ? createOp('put', collection, doc, existing)
          : null;
      await store.put(doc);
      results.push({ doc, op });
    }

    if (queue) {
      await this.enqueueOps(
        queue,
        tx.objectStore(META_STORE),
        results.flatMap((r) => (r.op ? [r.op] : [])),
      );
    }
    await tx.done;
    return results;
  }

  /**
   * Soft-delete many ids in one transaction. Missing ids are skipped.
   */
  async deleteMany(
    collection: string,
    ids: string[],
    options: WriteOptions = {},
  ): Promise<
    Array<{
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }>
  > {
    if (ids.length === 0) {
      return [];
    }
    const enqueueSync = options.enqueueSync !== false;
    const db = await this.requireDb();
    const storeNames = enqueueSync
      ? [collection, SYNC_QUEUE_STORE, META_STORE]
      : [collection];
    const tx = db.transaction(storeNames, 'readwrite');
    const store = tx.objectStore(collection);
    const queue = enqueueSync ? tx.objectStore(SYNC_QUEUE_STORE) : null;
    const results: Array<{
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }> = [];

    for (const id of ids) {
      const existing = (await store.get(id)) as
        | (DocumentMeta & Record<string, unknown>)
        | undefined;
      if (!existing || existing._deleted) {
        continue;
      }
      const doc = withSoftDelete(existing);
      const op: PendingOp | null =
        enqueueSync && queue
          ? createOp('delete', collection, doc, existing)
          : null;
      await store.put(doc);
      results.push({ doc, op });
    }

    if (queue) {
      await this.enqueueOps(
        queue,
        tx.objectStore(META_STORE),
        results.flatMap((r) => (r.op ? [r.op] : [])),
      );
    }
    await tx.done;
    return results;
  }

  /**
   * Soft-delete every non-deleted document in the collection (one transaction).
   */
  async clear(
    collection: string,
    options: WriteOptions = {},
  ): Promise<
    Array<{
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }>
  > {
    const db = await this.requireDb();
    const all = (await db.getAll(collection)) as Array<
      DocumentMeta & Record<string, unknown>
    >;
    const ids = all.filter((d) => !d._deleted).map((d) => d.id);
    return this.deleteMany(collection, ids, options);
  }

  /**
   * Apply put / putMany / delete / clear across one or more collections in a
   * single IDB transaction. Missing delete targets are skipped (same as
   * `deleteMany`). `clear` soft-deletes every non-deleted doc in the store.
   *
   * Limits: all object stores must exist in the schema; stores are opened
   * upfront (IndexedDB cannot add stores mid-transaction); no nested txs.
   */
  async batch(
    ops: BatchOp[],
    options: WriteOptions = {},
  ): Promise<
    Array<{
      type: 'put' | 'delete';
      collection: string;
      id: string;
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }>
  > {
    if (ops.length === 0) {
      return [];
    }

    const schema = this.schema;
    if (!schema) {
      throw dbError('StorageError', 'Database not initialized');
    }

    for (const op of ops) {
      if (!(op.collection in schema)) {
        throw dbError(
          'InvalidRequest',
          `Unknown collection: ${op.collection}`,
        );
      }
    }

    const enqueueSync = options.enqueueSync !== false;
    const db = await this.requireDb();
    const collections = [...new Set(ops.map((o) => o.collection))];
    const storeNames = enqueueSync
      ? [...collections, SYNC_QUEUE_STORE, META_STORE]
      : collections;
    const tx = db.transaction(storeNames, 'readwrite');
    const queue = enqueueSync ? tx.objectStore(SYNC_QUEUE_STORE) : null;
    const results: Array<{
      type: 'put' | 'delete';
      collection: string;
      id: string;
      doc: DocumentMeta & Record<string, unknown>;
      op: PendingOp | null;
    }> = [];

    const pushPut = async (
      collection: string,
      payload: Record<string, unknown> & { id: string },
    ): Promise<void> => {
      const store = tx.objectStore(collection);
      const existing = (await store.get(payload.id)) as
        | (DocumentMeta & Record<string, unknown>)
        | undefined;
      const doc = withMeta(payload.id, payload, existing ?? null);
      const op: PendingOp | null =
        enqueueSync && queue
          ? createOp('put', collection, doc, existing)
          : null;
      await store.put(doc);
      results.push({ type: 'put', collection, id: doc.id, doc, op });
    };

    const pushDelete = async (
      collection: string,
      existing: DocumentMeta & Record<string, unknown>,
    ): Promise<void> => {
      const store = tx.objectStore(collection);
      const doc = withSoftDelete(existing);
      const op: PendingOp | null =
        enqueueSync && queue
          ? createOp('delete', collection, doc, existing)
          : null;
      await store.put(doc);
      results.push({
        type: 'delete',
        collection,
        id: String(existing.id),
        doc,
        op,
      });
    };

    for (const item of ops) {
      if (item.type === 'put') {
        await pushPut(item.collection, item.doc);
      } else if (item.type === 'putMany') {
        for (const doc of item.docs) {
          await pushPut(item.collection, doc);
        }
      } else if (item.type === 'delete') {
        const store = tx.objectStore(item.collection);
        const existing = (await store.get(item.id)) as
          | (DocumentMeta & Record<string, unknown>)
          | undefined;
        if (!existing || existing._deleted) {
          continue;
        }
        await pushDelete(item.collection, existing);
      } else {
        // clear — soft-delete all non-deleted docs in the collection
        const store = tx.objectStore(item.collection);
        const all = (await store.getAll()) as Array<
          DocumentMeta & Record<string, unknown>
        >;
        for (const existing of all) {
          if (existing._deleted) continue;
          await pushDelete(item.collection, existing);
        }
      }
    }

    if (queue) {
      await this.enqueueOps(
        queue,
        tx.objectStore(META_STORE),
        results.flatMap((r) => (r.op ? [r.op] : [])),
      );
    }
    await tx.done;
    return results;
  }

  /** Pending ops in the order they were written. */
  async getPendingOps(): Promise<PendingOp[]> {
    const db = await this.requireDb();
    const ops = (await db.getAll(SYNC_QUEUE_STORE)) as PendingOp[];
    return ops.sort(comparePendingOps);
  }

  async removePendingOps(opIds: string[]): Promise<void> {
    const db = await this.requireDb();
    const tx = db.transaction(SYNC_QUEUE_STORE, 'readwrite');
    for (const opId of opIds) {
      await tx.store.delete(opId);
    }
    await tx.done;
  }

  /** Mark pending ops as failed (push conflict) without removing them. */
  async markPendingOpsFailed(
    failures: Array<{ opId: string; reason: string }>,
  ): Promise<void> {
    if (failures.length === 0) return;
    const db = await this.requireDb();
    const tx = db.transaction(SYNC_QUEUE_STORE, 'readwrite');
    for (const { opId, reason } of failures) {
      const existing = (await tx.store.get(opId)) as PendingOp | undefined;
      if (!existing) continue;
      await tx.store.put({ ...existing, failedReason: reason });
    }
    await tx.done;
  }

  async getCursor(): Promise<string | null> {
    const db = await this.requireDb();
    const row = (await db.get(META_STORE, CURSOR_KEY)) as
      | { key: string; value: string }
      | undefined;
    return row?.value ?? null;
  }

  async setCursor(cursor: string | null): Promise<void> {
    const db = await this.requireDb();
    if (cursor === null) {
      await db.delete(META_STORE, CURSOR_KEY);
    } else {
      await db.put(META_STORE, { key: CURSOR_KEY, value: cursor });
    }
  }

  /**
   * Merge one change from the server.
   *
   * `lww` keeps whichever side is newer. `ask` trusts the server unless this
   * device has unsynced edits to the document; then nothing is written and
   * `conflict` holds the local version for `settleConflict`.
   */
  async applyRemoteChange(
    change: { collection: string; doc: StoredDoc; kind: 'put' | 'delete' },
    mode: 'lww' | 'ask' = 'lww',
  ): Promise<{
    doc: StoredDoc;
    applied: boolean;
    /** Present when an existing local doc participated in LWW. */
    lww?: {
      outcome: 'local-wins' | 'remote-applied';
      local: StoredDoc;
      remote: StoredDoc;
    };
    conflict?: StoredDoc;
  }> {
    const db = await this.requireDb();
    const { collection, doc, kind } = change;
    // One transaction: a local write cannot slip in between read and write.
    const tx = db.transaction([collection, SYNC_QUEUE_STORE], 'readwrite');
    const store = tx.objectStore(collection);
    const queue = tx.objectStore(SYNC_QUEUE_STORE);
    const existing = (await store.get(doc.id)) as StoredDoc | undefined;

    // Our own push coming back.
    if (existing && sameRevision(existing, doc)) {
      return { doc: existing, applied: false };
    }

    const pending = (
      (await queue
        .index(QUEUE_DOC_INDEX)
        .getAll([collection, doc.id])) as PendingOp[]
    ).sort(comparePendingOps);

    if (existing && mode === 'ask' && pending.length > 0) {
      const base = pending[0]!.base;
      const alreadySeen =
        base?.version === doc._version && base.updatedAt === doc._updatedAt;
      return alreadySeen
        ? { doc: existing, applied: false }
        : { doc: existing, applied: false, conflict: existing };
    }

    const localWins =
      mode === 'lww' &&
      existing !== undefined &&
      (existing._updatedAt > doc._updatedAt ||
        (existing._updatedAt === doc._updatedAt &&
          existing._version >= doc._version));
    if (localWins) {
      return {
        doc: existing,
        applied: false,
        lww: { outcome: 'local-wins', local: existing, remote: doc },
      };
    }

    const toStore = { ...doc, _deleted: kind === 'delete' };
    await store.put(toStore);
    // Edits that lost must not be pushed over the version that won.
    for (const op of pending) await queue.delete(op.opId);
    await tx.done;
    return {
      doc: toStore,
      applied: true,
      ...(existing && mode === 'lww'
        ? { lww: { outcome: 'remote-applied', local: existing, remote: doc } }
        : {}),
    };
  }

  /**
   * Write the outcome of a conflict. Returns null if the document was edited
   * after `local` was read, in which case the conflict must be looked at again.
   */
  async settleConflict(
    change: { collection: string; doc: StoredDoc; kind: 'put' | 'delete' },
    local: StoredDoc,
    resolution: ConflictResolution,
  ): Promise<StoredDoc | null> {
    const db = await this.requireDb();
    const { collection, doc: remote, kind } = change;
    const tx = db.transaction(
      [collection, SYNC_QUEUE_STORE, META_STORE],
      'readwrite',
    );
    const store = tx.objectStore(collection);
    const queue = tx.objectStore(SYNC_QUEUE_STORE);
    const current = (await store.get(remote.id)) as StoredDoc | undefined;
    if (!current || !sameRevision(current, local)) return null;

    const opIds = await queue
      .index(QUEUE_DOC_INDEX)
      .getAllKeys([collection, remote.id]);
    for (const opId of opIds) await queue.delete(opId);

    let settled: StoredDoc;
    if (resolution === 'remote') {
      settled = { ...remote, _deleted: kind === 'delete' };
    } else {
      const merged = resolution === 'local' ? local : resolution;
      settled = {
        ...merged,
        id: remote.id,
        _version: Math.max(local._version, remote._version) + 1,
        _updatedAt: Math.max(
          Date.now(),
          local._updatedAt + 1,
          remote._updatedAt + 1,
        ),
        _deleted: Boolean(merged._deleted),
      };
      await this.enqueueOps(queue, tx.objectStore(META_STORE), [
        createOp(settled._deleted ? 'delete' : 'put', collection, settled, remote),
      ]);
    }
    await store.put(settled);
    await tx.done;
    return settled;
  }

  /**
   * Physically remove soft-deleted docs last changed more than `olderThanMs`
   * ago. Deletes that are still waiting to be pushed are kept.
   */
  async purgeDeleted(olderThanMs: number): Promise<number> {
    const db = await this.requireDb();
    const cutoff = Date.now() - olderThanMs;
    let purged = 0;
    for (const collection of Object.keys(this.schema ?? {})) {
      const tx = db.transaction([collection, SYNC_QUEUE_STORE], 'readwrite');
      const queued = tx.objectStore(SYNC_QUEUE_STORE).index(QUEUE_DOC_INDEX);
      let cursor = await tx.objectStore(collection).openCursor();
      while (cursor) {
        const doc = cursor.value as StoredDoc;
        if (
          doc._deleted &&
          doc._updatedAt <= cutoff &&
          (await queued.count([collection, doc.id])) === 0
        ) {
          await cursor.delete();
          purged++;
        }
        cursor = await cursor.continue();
      }
      await tx.done;
    }
    return purged;
  }
}
