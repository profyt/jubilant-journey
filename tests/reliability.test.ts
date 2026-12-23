// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BroadcastChannel as NodeBroadcastChannel } from 'node:worker_threads';
import { openDB } from 'idb';
import { createDatabase, type DatabaseClient } from '../src/client/createDatabase.js';
import { withOptimisticPut } from '../src/client/optimistic.js';
import { ClientRegistry } from '../src/shared-worker/ClientRegistry.js';
import { DbEngine } from '../src/shared-worker/DbEngine.js';
import { MessageRouter } from '../src/shared-worker/MessageRouter.js';
import { RemoteSync } from '../src/shared-worker/RemoteSync.js';
import { computeSchemaVersion, type CollectionSchema } from '../src/shared/schema.js';
import type { PendingOp, RemoteSyncAdapter } from '../src/sync/RemoteSyncAdapter.js';

const schema = { todos: { keyPath: 'id', indexes: { byStatus: 'status' } } };
const uniqueName = () => `reliability-${Math.random()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const syncs: RemoteSync[] = [];
afterEach(() => {
  for (const sync of syncs.splice(0)) sync.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Real client + router + engine over MessageChannel; only SharedWorker is faked. */
function startWorker() {
  const engine = new DbEngine();
  const registry = new ClientRegistry();
  const sync = new RemoteSync(engine, registry, {
    debounceMs: 10,
    baseBackoffMs: 60_000,
    maxBackoffMs: 60_000,
  });
  syncs.push(sync);
  const router = new MessageRouter(engine, registry, sync);
  const workerPorts: MessagePort[] = [];
  const dbName = uniqueName();
  class FakeSharedWorker {
    port: MessagePort;
    constructor() {
      const channel = new MessageChannel();
      router.attach(channel.port1);
      workerPorts.push(channel.port1);
      this.port = channel.port2;
    }
    addEventListener() {}
  }
  const openTab = (remote?: RemoteSyncAdapter): Promise<DatabaseClient<typeof schema>> => {
    vi.stubGlobal('SharedWorker', FakeSharedWorker);
    return createDatabase({
      schema,
      dbName,
      mode: 'shared',
      sharedWorker: 'http://localhost/worker.js',
      remote,
    });
  };
  /** What WebKit does: same ports, brand-new worker state. */
  const restart = () => {
    sync.dispose();
    for (const port of workerPorts) port.onmessage = null;
    const fresh = new ClientRegistry();
    const freshEngine = new DbEngine();
    const freshSync = new RemoteSync(freshEngine, fresh, { debounceMs: 10 });
    syncs.push(freshSync);
    const freshRouter = new MessageRouter(freshEngine, fresh, freshSync);
    for (const port of workerPorts) freshRouter.attach(port);
  };
  return { engine, registry, sync, openTab, restart, ports: workerPorts };
}

const applyAll = async (ops: PendingOp[]) => ({ applied: ops.map((o) => o.opId) });

describe('schema upgrades', () => {
  it('opens after any additive change, whatever the schema hash does', async () => {
    let hashWentDown = 0;
    for (let i = 0; i < 40; i++) {
      const next = {
        todos: { keyPath: 'id', indexes: { byStatus: 'status', [`by${i}`]: `f${i}` } },
        [`extra${i}`]: { keyPath: 'id' },
      };
      if (computeSchemaVersion(next) < computeSchemaVersion(schema)) hashWentDown++;
      const dbName = uniqueName();
      const before = new DbEngine();
      await before.init(dbName, schema);
      await before.put('todos', { id: '1', title: 'kept' });

      // `before` stays open: it must step aside for the upgrade.
      const after = new DbEngine();
      await after.init(dbName, next);
      expect((await after.get('todos', '1'))?.title).toBe('kept');
      await after.put(`extra${i}`, { id: 'x' });

      expect((await before.get('todos', '1'))?.title).toBe('kept');
    }
    expect(hashWentDown).toBeGreaterThan(0);
  });

  it('upgrades a database created by 0.3.0 with a hash version', async () => {
    const dbName = uniqueName();
    const old = await openDB(dbName, 2_000_000_000, {
      upgrade(db) {
        db.createObjectStore('_meta', { keyPath: 'key' });
        db.createObjectStore('sync_queue', { keyPath: 'opId' });
        db.createObjectStore('todos', { keyPath: 'id' });
      },
    });
    await old.put('todos', { id: '1', status: 'open', _version: 1, _updatedAt: 1 });
    old.close();

    const engine = new DbEngine();
    await engine.init(dbName, schema);
    const rows = await engine.query({
      collection: 'todos',
      index: 'byStatus',
      range: { lower: 'open', upper: 'open' },
    });
    expect(rows).toHaveLength(1);
  });

  it('a tab on an older schema does not drop newer collections', async () => {
    const dbName = uniqueName();
    const next: CollectionSchema = { ...schema, notes: { keyPath: 'id' } };
    const first = new DbEngine();
    await first.init(dbName, next);
    await first.put('notes', { id: 'n1' });

    await first.init(dbName, schema); // same worker
    const other = new DbEngine(); // another worker
    await other.init(dbName, schema);

    expect(await first.get('notes', 'n1')).not.toBeNull();
    await first.batch([{ type: 'put', collection: 'notes', doc: { id: 'n2' } }]);
  });

  it('reports a key path change across sessions as SchemaMismatch', async () => {
    const dbName = uniqueName();
    await new DbEngine().init(dbName, schema);
    await expect(
      new DbEngine().init(dbName, { todos: { keyPath: 'other' } }),
    ).rejects.toMatchObject({ code: 'SchemaMismatch' });
  });

  it('two engines can create and upgrade the same database at once', async () => {
    const dbName = uniqueName();
    const engines = [new DbEngine(), new DbEngine(), new DbEngine()];
    await Promise.all(
      engines.map((e, i) =>
        e.init(dbName, { ...schema, [`own${i}`]: { keyPath: 'id' } }),
      ),
    );
    await Promise.all(engines.map((e, i) => e.put(`own${i}`, { id: 'x' })));
  });
});

describe('delegate failures', () => {
  it('a failed push is reported, retried later, and keeps the op', async () => {
    const { openTab } = startWorker();
    const db = await openTab({
      push: async () => {
        throw new Error('network down');
      },
      pull: async () => ({ changes: [], nextCursor: null }),
    });
    await db.put('todos', { id: '1' });
    const status = await db.syncNow();
    expect(status).toMatchObject({ lastError: 'network down', lastSyncAt: null, pending: 1 });
    expect(status.nextSyncAt).not.toBeNull();
  });

  it('a failed pull keeps the cursor', async () => {
    const { engine, openTab } = startWorker();
    let fail = false;
    const db = await openTab({
      push: applyAll,
      pull: async () => {
        if (fail) throw new Error('network down');
        return { changes: [], nextCursor: 'c1' };
      },
    });
    await db.syncNow();
    fail = true;
    expect((await db.syncNow()).lastError).toBe('network down');
    expect(await engine.getCursor()).toBe('c1');
  });
});

describe('sync queue', () => {
  it('returns ops in write order across all write methods', async () => {
    const engine = new DbEngine();
    await engine.init(uniqueName(), schema);
    for (let i = 0; i < 10; i++) await engine.put('todos', { id: 'same' });
    await engine.putMany('todos', [{ id: 'same' }, { id: 'same' }]);
    await engine.batch([{ type: 'put', collection: 'todos', doc: { id: 'same' } }]);
    await engine.delete('todos', 'same');
    const versions = (await engine.getPendingOps()).map((o) => o.doc._version);
    expect(versions).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
  });

  it('concurrent puts each get their own version', async () => {
    const engine = new DbEngine();
    await engine.init(uniqueName(), schema);
    await Promise.all([1, 2, 3, 4, 5].map((n) => engine.put('todos', { id: 'x', n })));
    expect((await engine.get('todos', 'x'))?._version).toBe(5);
  });

  it('pushes a write made while a sync is running', async () => {
    const { openTab } = startWorker();
    const pushed: string[] = [];
    const db = await openTab({
      push: async (ops) => {
        await sleep(80);
        pushed.push(...ops.map((o) => o.doc.id));
        return applyAll(ops);
      },
      pull: async () => ({ changes: [], nextCursor: null }),
    });
    await db.put('todos', { id: 'a' });
    await sleep(40);
    await db.put('todos', { id: 'b' });
    await vi.waitFor(() => expect(pushed).toEqual(['a', 'b']), { timeout: 2000 });
  });
});

describe('sync leader', () => {
  it('moves to another tab when the leader stops answering', async () => {
    const { registry, sync, openTab } = startWorker();
    const adapter = (onPull: () => void): RemoteSyncAdapter => ({
      push: applyAll,
      pull: async () => {
        onPull();
        return { changes: [], nextCursor: null };
      },
    });
    const pulledByB = vi.fn();
    await openTab(adapter(() => undefined));
    await openTab(adapter(pulledByB));

    registry.getSyncLeader()!.port.postMessage = () => undefined; // dead tab
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = sync.syncNow();
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sync.getStatus().lastError).toBe('Sync delegate timeout');
    });
    await first;
    vi.useRealTimers();

    expect((await sync.syncNow()).lastError).toBeNull();
    expect(pulledByB).toHaveBeenCalledOnce();
  });
});

describe('worker restart', () => {
  it('restores the session, subscriptions, pause state and pending sync', async () => {
    const { openTab, restart } = startWorker();
    const pushed: string[] = [];
    const db = await openTab({
      push: async (ops) => {
        pushed.push(...ops.map((o) => o.doc.id));
        return applyAll(ops);
      },
      pull: async () => ({ changes: [], nextCursor: null }),
    });
    const seen: string[] = [];
    db.subscribe('todos', (e) => seen.push(e.id));
    await db.pauseSync();
    await db.put('todos', { id: 'a' });

    restart();
    await db.put('todos', { id: 'b' });
    expect((await db.getSyncStatus()).paused).toBe(true);
    expect(seen).toEqual(['a', 'b']);
    await sleep(50);
    expect(pushed).toEqual([]);

    await db.resumeSync();
    await vi.waitFor(() => expect(pushed).toEqual(['a', 'b']));
  });
});

describe('request lost with the worker', () => {
  it('is resent to the new worker instead of timing out', async () => {
    const { openTab, restart, ports } = startWorker();
    const db = await openTab();
    ports[0]!.onmessage = () => undefined; // worker died: message swallowed
    const put = db.put('todos', { id: 'lost', title: 'x' });
    await sleep(20);
    restart();
    expect((await put).title).toBe('x');
    expect((await db.get('todos', 'lost'))?._version).toBe(1);
  });
});

describe('withOptimisticPut rollback', () => {
  const fail = async () => {
    throw new Error('500');
  };

  it('restores the previous doc after a failed update', async () => {
    const db = await startWorker().openTab();
    await db.put('todos', { id: '1', title: 'old' });
    await expect(
      withOptimisticPut(db, 'todos', { id: '1', title: 'new' }, fail),
    ).rejects.toThrow('500');
    expect((await db.get('todos', '1'))?.title).toBe('old');
  });

  it('removes the doc after a failed create', async () => {
    const db = await startWorker().openTab();
    await withOptimisticPut(db, 'todos', { id: '1' }, fail).catch(() => undefined);
    expect(await db.get('todos', '1')).toBeNull();
  });

  it('leaves a newer edit alone', async () => {
    const db = await startWorker().openTab();
    await db.put('todos', { id: '1', title: 'old' });
    await withOptimisticPut(db, 'todos', { id: '1', title: 'new' }, async () => {
      await db.put('todos', { id: '1', title: 'newest' });
      await fail();
    }).catch(() => undefined);
    expect((await db.get('todos', '1'))?.title).toBe('newest');
  });
});

describe('subscriptions', () => {
  it('each listener gets events for its own filter', async () => {
    const db = await startWorker().openTab();
    const seen: Record<string, string[]> = { open: [], done: [], all: [] };
    const listen = (key: string, status?: string) =>
      db.subscribe(
        'todos',
        (e) => seen[key]!.push(e.id),
        status ? { field: 'status', value: status } : undefined,
      );
    listen('open', 'open');
    await db.put('todos', { id: '1', status: 'open' });
    const stopDone = listen('done', 'done');
    const stopAll = listen('all');
    await db.put('todos', { id: '2', status: 'done' });
    stopAll();
    stopDone();
    await db.put('todos', { id: '3', status: 'done' });
    await db.put('todos', { id: '4', status: 'open' });
    expect(seen).toEqual({ open: ['1', '4'], done: ['2'], all: ['2'] });
  });

  it('without SharedWorker, a tab that is not subscribed still informs others', async () => {
    class FakeWorker extends EventTarget {
      constructor() {
        super();
        const engine = new DbEngine();
        const registry = new ClientRegistry();
        const router = new MessageRouter(engine, registry, new RemoteSync(engine, registry));
        const channel = new MessageChannel();
        router.attach(channel.port1);
        setTimeout(() => {
          const message = new Event('message');
          Object.assign(message, { data: { type: 'port' }, ports: [channel.port2] });
          this.dispatchEvent(message);
        });
      }
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('BroadcastChannel', NodeBroadcastChannel);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbName = uniqueName();
    const openTab = () =>
      createDatabase({ schema, dbName, mode: 'dedicated', dedicatedWorker: 'http://localhost/w.js' });
    const [writer, reader] = [await openTab(), await openTab()];
    const seen: string[] = [];
    reader.subscribe('todos', (e) => seen.push(e.id), { field: 'status', value: 'open' });
    await writer.put('todos', { id: '1', status: 'open' });
    await writer.put('todos', { id: '2', status: 'done' });
    await writer.put('todos', { id: '3', status: 'open' });
    await vi.waitFor(() => expect(seen).toEqual(['1', '3']));
    writer.close();
    reader.close();
  });
});

describe('document time', () => {
  it('an edit is newer than its base even when the local clock is behind', async () => {
    const engine = new DbEngine();
    await engine.init(uniqueName(), schema);
    const ahead = Date.now() + 3_600_000;
    await engine.applyRemoteChange({
      collection: 'todos',
      kind: 'put',
      doc: { id: '1', _version: 7, _updatedAt: ahead },
    });
    const { doc } = await engine.put('todos', { id: '1', title: 'edited' });
    expect(doc._updatedAt).toBeGreaterThan(ahead);
    expect((await engine.delete('todos', '1'))!.doc._updatedAt).toBeGreaterThan(doc._updatedAt);
  });
});
