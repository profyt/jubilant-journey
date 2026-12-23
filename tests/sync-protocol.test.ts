// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabase,
  type CreateDatabaseOptions,
} from '../src/client/createDatabase.js';
import { ClientRegistry } from '../src/shared-worker/ClientRegistry.js';
import { DbEngine } from '../src/shared-worker/DbEngine.js';
import { MessageRouter } from '../src/shared-worker/MessageRouter.js';
import { RemoteSync } from '../src/shared-worker/RemoteSync.js';
import type {
  PendingOp,
  RemoteChange,
  RemoteSyncAdapter,
} from '../src/sync/RemoteSyncAdapter.js';

const schema = { todos: { keyPath: 'id' } };
type Options = Partial<CreateDatabaseOptions<typeof schema>>;

const syncs: RemoteSync[] = [];
afterEach(() => {
  for (const sync of syncs.splice(0)) sync.dispose();
  vi.unstubAllGlobals();
});

function startWorker() {
  const engine = new DbEngine();
  const registry = new ClientRegistry();
  const sync = new RemoteSync(engine, registry);
  syncs.push(sync);
  const router = new MessageRouter(engine, registry, sync);
  const dbName = `protocol-${Math.random()}`;
  class FakeSharedWorker {
    port: MessagePort;
    constructor() {
      const channel = new MessageChannel();
      router.attach(channel.port1);
      this.port = channel.port2;
    }
    addEventListener() {}
  }
  const openTab = (options: Options) => {
    vi.stubGlobal('SharedWorker', FakeSharedWorker);
    return createDatabase({
      schema,
      dbName,
      mode: 'shared',
      sharedWorker: 'http://localhost/worker.js',
      ...options,
      syncOptions: { debounceMs: 5, ...options.syncOptions },
    });
  };
  return { engine, sync, openTab };
}

const remoteDoc = (
  id: string,
  version: number,
  fields: Record<string, unknown> = {},
  updatedAt = Date.now() + 1000,
): RemoteChange => ({
  collection: 'todos',
  kind: fields._deleted ? 'delete' : 'put',
  doc: { id, _version: version, _updatedAt: updatedAt, ...fields },
});

/** Adapter over a list of changes to deliver; records what was pushed. */
function fakeRemote(overrides: Partial<RemoteSyncAdapter> = {}) {
  const pushes: PendingOp[][] = [];
  const outbox: RemoteChange[] = [];
  const remote: RemoteSyncAdapter = {
    push: async (ops) => {
      pushes.push(ops);
      return { applied: ops.map((o) => o.opId) };
    },
    pull: async () => ({ changes: outbox.splice(0), nextCursor: 'c' }),
    ...overrides,
  };
  return { remote, pushes, outbox };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe('paged pull', () => {
  it('pulls until hasMore is false and saves each page', async () => {
    const { engine, openTab } = startWorker();
    const cursors: Array<string | null> = [];
    const db = await openTab({
      remote: fakeRemote({
        pull: async (cursor) => {
          cursors.push(cursor);
          const page = Number(cursor ?? 0) + 1;
          return {
            changes: [remoteDoc(`d${page}`, 1)],
            nextCursor: String(page),
            hasMore: page < 3,
          };
        },
      }).remote,
    });
    await db.syncNow();
    expect(cursors).toEqual([null, '1', '2']);
    expect(await db.count('todos')).toBe(3);
    expect(await engine.getCursor()).toBe('3');
  });

  it('stops with an error when the cursor does not move', async () => {
    const pull = vi.fn(async () => ({ changes: [], nextCursor: 'same', hasMore: true }));
    const db = await startWorker().openTab({ remote: fakeRemote({ pull }).remote });
    expect((await db.syncNow()).lastError).toMatch(/hasMore/);
    expect(pull).toHaveBeenCalledTimes(2);
  });
});

describe('push', () => {
  it('sends batches and only the latest op per document', async () => {
    const { remote, pushes } = fakeRemote();
    const db = await startWorker().openTab({ remote, syncOptions: { pushBatchSize: 2 } });
    await db.pauseSync();
    await db.put('todos', { id: 'a', n: 1 });
    await db.put('todos', { id: 'b', n: 1 });
    await db.put('todos', { id: 'a', n: 2 });
    await db.put('todos', { id: 'c', n: 1 });
    const status = await db.syncNow();
    expect(pushes.map((ops) => ops.map((o) => [o.doc.id, o.doc.n]))).toEqual([
      [['a', 2], ['b', 1]],
      [['c', 1]],
    ]);
    expect(status.pending).toBe(0);
  });

  it('coalesce: false sends every op', async () => {
    const { remote, pushes } = fakeRemote();
    const db = await startWorker().openTab({ remote, syncOptions: { coalesce: false } });
    await db.pauseSync();
    await db.put('todos', { id: 'a', n: 1 });
    await db.put('todos', { id: 'a', n: 2 });
    await db.syncNow();
    expect(pushes.flat().map((o) => o.doc.n)).toEqual([1, 2]);
  });

  it('a rejected op marks the edits it stands for, and discard drops them all', async () => {
    const { remote } = fakeRemote({
      push: async (ops) => ({
        applied: [],
        conflicts: ops.map((o) => ({ opId: o.opId, reason: 'no' })),
      }),
    });
    const db = await startWorker().openTab({ remote });
    await db.pauseSync();
    await db.put('todos', { id: 'a', n: 1 });
    await db.put('todos', { id: 'a', n: 2 });
    expect(await db.syncNow()).toMatchObject({ pending: 2, failed: 2 });
    expect(await db.discardFailedOps()).toMatchObject({ pending: 0 });
  });

  it('bulk writes respect pauseSync', async () => {
    const { remote, pushes } = fakeRemote();
    const db = await startWorker().openTab({ remote });
    await db.pauseSync();
    await db.putMany('todos', [{ id: 'a' }]);
    await new Promise((r) => setTimeout(r, 40));
    expect(pushes).toEqual([]);
  });
});

describe('getHeaders', () => {
  it('is asked per request and once more after a 401', async () => {
    let token = 'expired';
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers.Authorization!);
      return init.headers.Authorization === 'fresh'
        ? json({ changes: [], nextCursor: null })
        : json({}, 401);
    });
    const db = await startWorker().openTab({
      remote: {
        pushUrl: '/push',
        pullUrl: '/pull?tenant=1',
        getHeaders: ({ unauthorized }) => {
          if (unauthorized) token = 'fresh';
          return { Authorization: token };
        },
      },
    });
    expect((await db.syncNow()).lastError).toBeNull();
    expect((await db.syncNow()).lastError).toBeNull();
    expect(seen).toEqual(['expired', 'fresh', 'fresh']);
  });

  it('gives up after a second 401', async () => {
    const fetchMock = vi.fn(async () => json({}, 401));
    vi.stubGlobal('fetch', fetchMock);
    const db = await startWorker().openTab({
      remote: { pushUrl: '/push', pullUrl: '/pull', getHeaders: () => ({}) },
    });
    expect((await db.syncNow()).lastError).toBe('Pull failed: 401');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('resolveConflict', () => {
  /** A doc known to both sides, then edited here while the server moves on. */
  async function diverge(resolveConflict: Options['resolveConflict'], remoteVersion = 2) {
    let reject = true;
    const { remote, pushes, outbox } = fakeRemote({
      push: async (ops) => {
        if (reject) {
          return { applied: [], conflicts: ops.map((o) => ({ opId: o.opId, reason: 'stale' })) };
        }
        pushes.push(ops);
        return { applied: ops.map((o) => o.opId) };
      },
    });
    const db = await startWorker().openTab({ remote, resolveConflict });
    outbox.push(remoteDoc('a', 1, { title: 'base', done: false }, 1000));
    await db.syncNow();
    await db.pauseSync();
    await db.put('todos', { id: 'a', title: 'mine', done: false });
    outbox.push(remoteDoc('a', remoteVersion, { title: 'base', done: true }, 2000));
    const sync = async () => {
      const status = await db.syncNow();
      reject = false;
      return status;
    };
    return { db, pushes, sync };
  }

  it('merges both sides and pushes the result', async () => {
    const seen: unknown[] = [];
    const { db, pushes, sync } = await diverge(({ local, remote }) => {
      seen.push([local.title, remote.done]);
      return { ...local, done: remote.done };
    });
    await sync();
    await db.syncNow();
    expect(seen).toEqual([['mine', true]]);
    expect(await db.get('todos', 'a')).toMatchObject({ title: 'mine', done: true });
    const [op] = pushes.flat();
    expect(op!.doc).toMatchObject({ title: 'mine', done: true });
    expect(op!.doc._updatedAt).toBeGreaterThan(2000);
    expect(op!.base).toEqual({ version: 2, updatedAt: 2000 });
    expect((await db.getSyncStatus()).pending).toBe(0);
  });

  it('merges before pushing, so that a later edit does not hide the other one', async () => {
    const { remote, pushes, outbox } = fakeRemote();
    const db = await startWorker().openTab({
      remote,
      resolveConflict: ({ local, remote: theirs }) => ({ ...local, done: theirs.done }),
    });
    outbox.push(remoteDoc('a', 1, { title: 'base', done: false }, 1000));
    await db.syncNow();
    await db.pauseSync();
    await db.put('todos', { id: 'a', title: 'mine', done: false });
    outbox.push(remoteDoc('a', 2, { title: 'base', done: true }, 2000));
    await db.syncNow();
    expect(pushes.flat().map((op) => op.doc)).toMatchObject([{ title: 'mine', done: true }]);
  });

  it("'remote' takes the server version, though it is older, and drops the edit", async () => {
    const { db, sync } = await diverge(() => 'remote');
    expect(await sync()).toMatchObject({ pending: 0 });
    expect(await db.get('todos', 'a')).toMatchObject({ title: 'base', done: true });
  });

  it("'local' keeps the edit and pushes it as the newest version", async () => {
    const { db, pushes, sync } = await diverge(async () => 'local', 9);
    await sync();
    await db.syncNow();
    expect(pushes.flat()[0]!.doc).toMatchObject({ title: 'mine', _version: 10 });
  });

  it('asks again if the document is edited while resolving', async () => {
    let calls = 0;
    const context: { db?: Awaited<ReturnType<typeof diverge>>['db'] } = {};
    const { db, sync } = await diverge(async ({ local }) => {
      if (++calls === 1) {
        await context.db!.put('todos', { id: 'a', title: 'newer', done: false });
      }
      return { ...local, merged: true };
    });
    context.db = db;
    await sync();
    expect(calls).toBe(2);
    expect(await db.get('todos', 'a')).toMatchObject({ title: 'newer', merged: true });
  });

  it('a throwing resolver fails the sync and keeps both cursor and edit', async () => {
    const { db, sync } = await diverge(() => {
      throw new Error('cannot merge');
    });
    expect(await sync()).toMatchObject({ lastError: 'cannot merge', pending: 1 });
    expect((await db.get('todos', 'a'))!.title).toBe('mine');
  });

  it('is not asked about our own earlier push', async () => {
    const resolveConflict = vi.fn(() => 'remote' as const);
    const { remote, outbox } = fakeRemote();
    const { openTab } = startWorker();
    const db = await openTab({ remote, resolveConflict });
    await db.pauseSync();
    const first = await db.put('todos', { id: 'a', n: 1 });
    await db.syncNow();
    remote.push = async () => ({ applied: [] }); // second edit stays queued
    await db.put('todos', { id: 'a', n: 2 });
    outbox.push({ collection: 'todos', kind: 'put', doc: first });
    await db.syncNow();
    expect(resolveConflict).not.toHaveBeenCalled();
    expect((await db.get('todos', 'a'))!.n).toBe(2);
  });
});

describe('last write wins', () => {
  it('drops queued edits that lost and stays quiet about its own echo', async () => {
    const onConflict = vi.fn();
    const { remote, pushes, outbox } = fakeRemote();
    const db = await startWorker().openTab({ remote, onConflict });
    await db.pauseSync();
    const mine = await db.put('todos', { id: 'a', n: 1 });
    outbox.push({ collection: 'todos', kind: 'put', doc: mine });
    await db.syncNow();
    expect(onConflict).not.toHaveBeenCalled();

    remote.push = async () => ({ applied: [] });
    await db.put('todos', { id: 'a', n: 2 });
    outbox.push(remoteDoc('a', 9, { n: 3 }));
    expect(await db.syncNow()).toMatchObject({ pending: 0 });
    expect((await db.get('todos', 'a'))!.n).toBe(3);
    expect(onConflict).toHaveBeenCalledOnce();
    expect(pushes).toHaveLength(1);
  });
});

describe('deleted documents', () => {
  it('purgeDeleted removes synced tombstones only', async () => {
    const { remote } = fakeRemote();
    const db = await startWorker().openTab({ remote });
    await db.pauseSync();
    await db.putMany('todos', [{ id: 'keep' }, { id: 'synced' }, { id: 'queued' }]);
    await db.delete('todos', 'synced');
    await db.syncNow();
    await db.delete('todos', 'queued');
    expect(await db.purgeDeleted({ olderThanMs: 60_000 })).toBe(0);
    expect(await db.purgeDeleted()).toBe(1);
    const left = await db.query('todos', { includeDeleted: true });
    expect(left.map((d) => d.id).sort()).toEqual(['keep', 'queued']);
  });
});

describe('remote change signals', () => {
  it('adapter.subscribe runs in one tab, triggers pulls and moves with the leader', async () => {
    const { openTab } = startWorker();
    const active: Array<() => void> = [];
    const outbox: RemoteChange[] = [];
    const remote = fakeRemote({
      pull: async () => ({ changes: outbox.splice(0), nextCursor: 'c' }),
      subscribe: (onChange) => {
        active.push(onChange);
        return () => active.splice(active.indexOf(onChange), 1);
      },
    }).remote;
    const first = await openTab({ remote });
    const second = await openTab({ remote });
    await vi.waitFor(() => expect(active).toHaveLength(1));

    outbox.push(remoteDoc('a', 1));
    active[0]!();
    await vi.waitFor(async () => expect(await second.get('todos', 'a')).not.toBeNull());

    const before = active[0];
    first.close();
    await vi.waitFor(() => {
      expect(active).toHaveLength(1);
      expect(active[0]).not.toBe(before);
    });
  });

  it('eventsUrl: pulls on connect and on every event, with auth headers', async () => {
    let send!: (text: string) => void;
    let eventsAuth: string | undefined;
    let pulls = 0;
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      if (!url.endsWith('/events')) {
        pulls++;
        return json({ changes: [], nextCursor: null });
      }
      eventsAuth = init.headers.Authorization;
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start: (c) => {
            send = (text) => c.enqueue(encoder.encode(text));
          },
        }),
      );
    });
    await startWorker().openTab({
      remote: {
        pushUrl: '/push',
        pullUrl: '/pull',
        eventsUrl: '/events',
        getHeaders: () => ({ Authorization: 'me' }),
      },
    });
    await vi.waitFor(() => expect(pulls).toBe(1));
    expect(eventsAuth).toBe('me');

    send(': heartbeat\n\n');
    await new Promise((r) => setTimeout(r, 40));
    expect(pulls).toBe(1);

    send('da');
    send('ta: {}\n\n');
    await vi.waitFor(() => expect(pulls).toBe(2));
  });

  it('eventsUrl: a rejected token is refreshed without waiting', async () => {
    const asked: boolean[] = [];
    let streams = 0;
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      if (!url.endsWith('/events')) return json({ changes: [], nextCursor: null });
      if (init.headers.Authorization !== 'fresh') return json({}, 401);
      streams++;
      return new Response(new ReadableStream());
    });
    await startWorker().openTab({
      remote: {
        pushUrl: '/push',
        pullUrl: '/pull',
        eventsUrl: '/events',
        getHeaders: ({ unauthorized }) => {
          asked.push(unauthorized);
          return { Authorization: unauthorized ? 'fresh' : 'expired' };
        },
      },
    });
    await vi.waitFor(() => expect(streams).toBe(1), { timeout: 500 });
    expect(asked.slice(0, 2)).toEqual([false, true]);
  });

  it('a signal that arrives during a sync causes another pull', async () => {
    const { sync, openTab } = startWorker();
    let pulls = 0;
    const db = await openTab({
      remote: fakeRemote({
        pull: async () => {
          if (++pulls === 1) sync.remoteChanged();
          return { changes: [], nextCursor: null };
        },
      }).remote,
    });
    await db.syncNow();
    await vi.waitFor(() => expect(pulls).toBe(2));
  });
});

it('several edits sent as one are based on the version the server knows', async () => {
  const { remote, pushes, outbox } = fakeRemote();
  const db = await startWorker().openTab({ remote });
  outbox.push(remoteDoc('a', 1, { n: 0 }, 1000));
  await db.syncNow();
  await db.pauseSync();
  await db.put('todos', { id: 'a', n: 1 });
  await db.put('todos', { id: 'a', n: 2 });
  await db.syncNow();
  expect(pushes.flat()).toMatchObject([
    { doc: { n: 2 }, base: { version: 1, updatedAt: 1000 } },
  ]);
});
