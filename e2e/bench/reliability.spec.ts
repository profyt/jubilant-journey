import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

/**
 * Behaviour that fakes cannot prove: tab death seen through Web Locks and
 * IndexedDB upgrades across live connections. Serves the built `dist/` as is.
 */
const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
let server: Server;
let origin: string;

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>reliability</title>');
      return;
    }
    try {
      const body = await readFile(path.join(dist, path.normalize(pathname)));
      res.setHeader('Content-Type', 'text/javascript');
      res.end(body);
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(() => {
  server.close();
});

async function openDb(
  page: Page,
  options: { dbName: string; mode: string; schema: object; remote?: boolean },
): Promise<void> {
  await page.goto(origin);
  await page.evaluate(async ({ remote, ...rest }) => {
    const lib = await import(/* @vite-ignore */ `${location.origin}/index.js`);
    const w = window as any;
    w.pulls = 0;
    w.db = await lib.createDatabase({
      ...rest,
      remote: remote && {
        push: async (ops: any[]) => ({ applied: ops.map((o) => o.opId) }),
        pull: async () => {
          w.pulls++;
          return { changes: [], nextCursor: null };
        },
      },
    });
  }, options);
}

const todos = { todos: { keyPath: 'id' } };

test('another tab takes over sync when the leader tab is closed', async ({ context }) => {
  const options = { dbName: 'leader', mode: 'shared', schema: todos, remote: true };
  const leader = await context.newPage();
  await openDb(leader, options);
  const follower = await context.newPage();
  await openDb(follower, options);

  await follower.evaluate(() => (window as any).db.syncNow());
  expect(await leader.evaluate(() => (window as any).pulls)).toBe(1);
  expect(await follower.evaluate(() => (window as any).pulls)).toBe(0);

  await leader.close(); // no db.close()

  // Well under the 30 s delegate timeout.
  await expect
    .poll(
      () =>
        follower.evaluate(async () => {
          void (window as any).db.syncNow();
          await new Promise((r) => setTimeout(r, 200));
          return (window as any).pulls;
        }),
      { timeout: 10_000 },
    )
    .toBeGreaterThan(0);
});

test('remaining tabs keep working and stay live after the first tab closes', async ({
  context,
}) => {
  const options = { dbName: 'survivors', mode: 'shared', schema: todos };
  const first = await context.newPage();
  await openDb(first, options);
  const reader = await context.newPage();
  await openDb(reader, options);
  const writer = await context.newPage();
  await openDb(writer, options);
  await first.evaluate(() => (window as any).db.put('todos', { id: 'before' }));
  await reader.evaluate(() => {
    const w = window as any;
    w.seen = [];
    w.db.subscribe('todos', (e: any) => w.seen.push(e.id));
    return w.db.count('todos'); // flush the subscribe message
  });

  await first.close(); // WebKit restarts the SharedWorker here

  // The reader stays passive: it must resubscribe without calling anything.
  let n = 0;
  await expect
    .poll(async () => {
      await writer.evaluate((id) => (window as any).db.put('todos', { id }), `after-${n++}`);
      return reader.evaluate(() => (window as any).seen.length);
    }, { timeout: 10_000 })
    .toBeGreaterThan(0);
  expect(await writer.evaluate(() => (window as any).db.get('todos', 'before'))).not.toBeNull();
});

test('tabs without SharedWorker do not push the same op twice', async ({ context }) => {
  const received: string[] = [];
  await context.route('**/push', async (route) => {
    const { ops } = route.request().postDataJSON() as { ops: Array<{ opId: string }> };
    received.push(...ops.map((o) => o.opId));
    await new Promise((r) => setTimeout(r, 150));
    await route.fulfill({ json: { applied: ops.map((o) => o.opId) } });
  });
  await context.route('**/pull', (route) =>
    route.fulfill({ json: { changes: [], nextCursor: null } }),
  );
  const tabs = [await context.newPage(), await context.newPage(), await context.newPage()];
  for (const tab of tabs) {
    await tab.goto(origin);
    await tab.evaluate(async () => {
      const lib = await import(/* @vite-ignore */ `${location.origin}/index.js`);
      (window as any).db = await lib.createDatabase({
        dbName: 'turns',
        mode: 'dedicated',
        schema: { todos: { keyPath: 'id' } },
        remote: { pushUrl: `${location.origin}/push`, pullUrl: `${location.origin}/pull` },
      });
      await (window as any).db.pauseSync();
    });
  }
  await tabs[0]!.evaluate(() => (window as any).db.put('todos', { id: '1' }));
  await Promise.all(tabs.map((t) => t.evaluate(() => (window as any).db.syncNow())));
  expect(received).toHaveLength(1);
});

test('schema upgrade proceeds while an older tab stays open', async ({ context }) => {
  const oldTab = await context.newPage();
  await openDb(oldTab, { dbName: 'upgrade', mode: 'dedicated', schema: todos });
  await oldTab.evaluate(() => (window as any).db.put('todos', { id: '1', title: 'kept' }));

  for (const name of ['notes', 'tags', 'events', 'files']) {
    const newTab = await context.newPage();
    await openDb(newTab, {
      dbName: 'upgrade',
      mode: 'dedicated',
      schema: { ...todos, [name]: { keyPath: 'id' } },
    });
    await newTab.evaluate((c) => (window as any).db.put(c, { id: 'x' }), name);
    const seen = await newTab.evaluate(() => (window as any).db.get('todos', '1'));
    expect(seen.title).toBe('kept');
  }

  const stillWorks = await oldTab.evaluate(() => (window as any).db.get('todos', '1'));
  expect(stillWorks.title).toBe('kept');
});
