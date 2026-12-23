import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runConformance } from '../../../src/conformance/index.js';
import { createApp } from '../src/app.js';
import { tokenAuth } from '../src/auth.js';
import { connectPostgres, migrate, type Database } from '../src/db.js';
import { ChangeEvents } from '../src/events.js';
import type { Op, PullResult, PushResult } from '../src/protocol.js';
import { pull, push } from '../src/storage.js';
import { connectPglite } from './pglite.js';

/** A database the tests may write to, e.g. the one from docker-compose.yml. */
const { TEST_DATABASE_URL } = process.env;

const op = (doc: Partial<Op['doc']> = {}, rest: Partial<Op> = {}): Op => ({
  opId: randomUUID(),
  collection: 'notes',
  kind: 'put',
  doc: { id: randomUUID(), _version: 1, _updatedAt: 1000, ...doc },
  ...rest,
});

describe('tokenAuth', () => {
  it.each([undefined, '', ' , ', 'no-user', ':alice', 'token:', 'a:x,a:y'])(
    'refuses to start with SYNC_TOKENS=%j',
    (config) => {
      expect(() => tokenAuth(config)).toThrow('SYNC_TOKENS');
    },
  );
});

const engines: Array<[string, () => Database]> = [['PGlite', connectPglite]];
if (TEST_DATABASE_URL) {
  engines.push(['Postgres', () => connectPostgres(TEST_DATABASE_URL)]);
}

describe.each(engines)('sync server on %s', (_name, connect) => {
  // New users per run, so the suite can be repeated on the same database.
  const alice = randomUUID();
  const bob = randomUUID();
  const as = (user: string) => ({ Authorization: `Bearer token-${user}` });
  let db: Database;
  let events: ChangeEvents;
  let server: Server;
  let url: string;

  beforeAll(async () => {
    db = connect();
    await migrate(db);
    await migrate(db);
    events = await ChangeEvents.start(db);
    const app = createApp({
      db,
      events,
      authenticate: tokenAuth(`token-${alice}:${alice},token-${bob}:${bob}`),
      corsOrigins: ['https://app.test'],
      maxBodyBytes: 200_000,
    });
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    if (!server.listening) await new Promise((done) => server.once('listening', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await db.close();
  });

  const post = (body: unknown, user = alice) =>
    fetch(`${url}/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...as(user) },
      body: JSON.stringify(body),
    });

  it('passes the conformance kit', async () => {
    const report = await runConformance({
      pushUrl: `${url}/sync/push`,
      pullUrl: `${url}/sync/pull`,
      headers: as(alice),
      otherUserHeaders: as(bob),
    });
    expect(report.results.filter((r) => r.status !== 'pass')).toEqual([]);
  }, 30_000);

  it('accepts the extra fields the client sends and any JSON string', async () => {
    const user = randomUUID();
    const sent = op({ text: 'nul \u0000, lone \ud800, emoji \u{1f600}' });
    await push(db, user, [sent]);
    expect((await pull(db, user, null, 10)).changes[0]?.doc).toEqual(sent.doc);

    const extra = { ...op(), seq: 4, base: { version: 1, updatedAt: 5 }, failedReason: 'x' };
    const created = { ...op(), base: null };
    const res = await post({ ops: [extra, created] });
    expect(await res.json()).toEqual({
      applied: [extra.opId, created.opId],
      conflicts: [],
    });
  });

  it('reports an opId repeated inside one push once', async () => {
    const one = op();
    const result = await push(db, randomUUID(), [one, one]);
    expect(result).toEqual({ applied: [one.opId], conflicts: [] });
  });

  it('limits the number of ops, the body size and the page size', async () => {
    const tooMany = await post({ ops: Array.from({ length: 501 }, () => op()) });
    expect(tooMany.status).toBe(400);
    expect((await post({ ops: [op({ text: 'x'.repeat(200_000) })] })).status).toBe(413);
    const pullWith = (query: string) =>
      fetch(`${url}/sync/pull?${query}`, { headers: as(alice) });
    expect((await pullWith('limit=0')).status).toBe(400);
    expect((await pullWith('limit=x')).status).toBe(400);
    expect((await pullWith('limit=99999999999999999999')).status).toBe(200);
    expect((await pullWith('cursor=99999999999999999999')).status).toBe(400);
    expect((await pullWith('cursor=9000000')).status).toBe(400);
    expect((await pullWith('cursor=')).status).toBe(200);
  });

  it('answers CORS for configured origins only, also on errors', async () => {
    const preflight = (origin: string) =>
      fetch(`${url}/sync/push`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'authorization,content-type,x-tenant',
        },
      });
    const allowed = await preflight('https://app.test');
    expect(allowed.ok).toBe(true);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://app.test');
    expect(allowed.headers.get('Access-Control-Allow-Headers')).toContain('x-tenant');
    const denied = await preflight('https://evil.test');
    expect(denied.headers.get('Access-Control-Allow-Origin')).toBeNull();

    for (const [headers, status] of [
      [{}, 401],
      [as(alice), 400],
    ] as const) {
      const res = await fetch(`${url}/sync/pull?cursor=bad`, {
        headers: { Origin: 'https://app.test', ...headers },
      });
      expect(res.status).toBe(status);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.test');
    }
  });

  it('streams an event per change to that user only and cleans up', async () => {
    const abort = new AbortController();
    const open = async (user: string) => {
      const res = await fetch(`${url}/sync/events`, {
        headers: as(user),
        signal: abort.signal,
      });
      expect(res.headers.get('Content-Type')).toContain('text/event-stream');
      const received = { text: '' };
      void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of res.body!) received.text += decoder.decode(chunk);
      })().catch(() => {});
      await vi.waitFor(() => expect(received.text).toContain(': connected'));
      return received;
    };
    expect((await fetch(`${url}/sync/events`)).status).toBe(401);
    const [mine, theirs] = await Promise.all([open(alice), open(bob)]);
    expect(events.size).toBe(2);

    const write = op({ text: 'secret' });
    await post({ ops: [write] });
    await vi.waitFor(() => expect(mine.text.match(/^data:/gm)).toHaveLength(1));
    // Neither a repeated nor a stale op changes data.
    await post({ ops: [write, op({ ...write.doc, _updatedAt: 1 })] });
    await post({ ops: [op()] });
    await vi.waitFor(() => expect(mine.text.match(/^data:/gm)).toHaveLength(2));
    expect(mine.text).not.toContain('secret');
    expect(theirs.text).not.toContain('data:');

    abort.abort();
    await vi.waitFor(() => expect(events.size).toBe(0));
  });

  it('sends heartbeats', async () => {
    const reader = events.stream(randomUUID(), 5).getReader();
    await reader.read();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe(': heartbeat\n\n');
    await reader.cancel();
    expect(events.size).toBe(0);
  });

  it('keeps every document when many pushes and a reader run at once', async () => {
    const user = randomUUID();
    const shared = randomUUID();
    const pushes = Array.from({ length: 50 }, (_, i) => [
      op(),
      op({ id: shared, _updatedAt: 1000 + i }),
    ]);
    const seen = new Map<string, number>();
    let cursor: string | null = null;
    const read = async () => {
      let page: PullResult;
      do {
        page = await pull(db, user, cursor, 7);
        for (const { doc } of page.changes) seen.set(doc.id, doc._updatedAt);
        cursor = page.nextCursor;
      } while (page.hasMore);
    };
    let writing = true;
    const written: Promise<PushResult[]> = Promise.all(
      pushes.map((ops) => push(db, user, ops)),
    ).finally(() => {
      writing = false;
    });
    while (writing) await read();
    await written;
    await read();
    expect(seen.size).toBe(51);
    expect(seen.get(shared)).toBe(1049);
  }, 20_000);
});

// PGlite runs transactions one by one, so these need a server.
describe.skipIf(!TEST_DATABASE_URL)('Postgres with several connections', () => {
  let db: Database;
  let otherProcess: Database;
  beforeAll(async () => {
    db = connectPostgres(TEST_DATABASE_URL!);
    otherProcess = connectPostgres(TEST_DATABASE_URL!);
    await Promise.all([migrate(db), migrate(otherProcess)]);
  });
  afterAll(() => Promise.all([db.close(), otherProcess.close()]));

  /** A database whose next transaction waits for `release` right before COMMIT. */
  function heldBeforeCommit() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    const held: Database = {
      ...db,
      transaction: (work) =>
        db.transaction(async (tx) => {
          const result = await work(tx);
          reached();
          await gate;
          return result;
        }),
    };
    return { held, waiting, release };
  }

  it('makes a second push wait, so no later revision is visible first', async () => {
    const user = randomUUID();
    const { held, waiting, release } = heldBeforeCommit();
    const [first, second] = [op(), op()];
    const firstPush = push(held, user, [first]);
    await waiting;
    let secondDone = false;
    const secondPush = push(otherProcess, user, [second]).then(() => {
      secondDone = true;
    });
    // Another user is not blocked by the held transaction.
    await push(otherProcess, randomUUID(), [op()]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(secondDone).toBe(false);
    expect((await pull(db, user, null, 10)).changes).toEqual([]);

    release();
    await Promise.all([firstPush, secondPush]);
    const { changes } = await pull(db, user, null, 10);
    expect(changes.map((c) => c.doc.id)).toEqual([first.doc.id, second.doc.id]);
  });

  it('delivers events to other processes, also after a lost connection', async () => {
    const user = randomUUID();
    const events = await ChangeEvents.start(otherProcess);
    const reader = events.stream(user).getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toBe(': connected\n\n');
    await push(db, user, [op()]);
    expect(await next()).toContain('data:');

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE query = 'LISTEN sync_changes' AND datname = current_database()`,
    );
    expect(await next()).toContain('data:');
    quiet.mockRestore();
    await push(db, user, [op()]);
    expect(await next()).toContain('data:');
    await reader.cancel();
  }, 15_000);
});
