import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
let app: Server;
let origin: string;

test.beforeAll(async () => {
  app = createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (pathname === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>sync</title>');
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
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

test.afterAll(() => {
  app.close();
});

/** A separate browser profile, like another device of the same user. */
async function openDevice(
  browser: Browser,
  server: string,
  user: string,
  mode: 'shared' | 'dedicated' = 'shared',
): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(origin);
  await page.evaluate(
    async ({ server, user, mode }) => {
      const lib = await import(/* @vite-ignore */ `${location.origin}/index.js`);
      let token = 'expired';
      (window as any).db = await lib.createDatabase({
        dbName: 'app',
        mode,
        schema: { notes: { keyPath: 'id' } },
        remote: {
          pushUrl: `${server}/sync/push`,
          pullUrl: `${server}/sync/pull`,
          eventsUrl: `${server}/sync/events`,
          getHeaders: ({ unauthorized }: { unauthorized: boolean }) => {
            if (unauthorized) token = user;
            return { Authorization: `Bearer ${token}` };
          },
        },
        // Each side edits its own field in these tests.
        resolveConflict: ({ local, remote }: any) => ({
          ...remote,
          title: local.titleBy > remote.titleBy ? local.title : remote.title,
          titleBy: Math.max(local.titleBy, remote.titleBy),
          text: local.textBy > remote.textBy ? local.text : remote.text,
          textBy: Math.max(local.textBy, remote.textBy),
        }),
      });
    },
    { server, user, mode },
  );
  return page;
}

const get = (page: Page, id: string) =>
  page.evaluate((id) => (window as any).db.get('notes', id), id);
const put = (page: Page, doc: object) =>
  page.evaluate((doc) => (window as any).db.put('notes', doc), doc);
const call = (page: Page, method: string) =>
  page.evaluate((m) => (window as any).db[m](), method);

for (const mode of ['shared', 'dedicated'] as const) {
  test(`${mode}: writes and deletes reach the other device by themselves`, async ({
    browser,
    baseURL,
  }) => {
    const user = `e2e-${randomUUID()}`;
    const a = await openDevice(browser, baseURL!, user, mode);
    const b = await openDevice(browser, baseURL!, user, mode);
    const stranger = await openDevice(browser, baseURL!, `e2e-${randomUUID()}`, mode);

    await put(a, { id: '1', title: 'from a' });
    await expect.poll(async () => (await get(b, '1'))?.title).toBe('from a');
    await put(b, { id: '1', title: 'from b' });
    await expect.poll(async () => (await get(a, '1'))?.title).toBe('from b');
    await a.evaluate(() => (window as any).db.delete('notes', '1'));
    await expect.poll(() => get(b, '1')).toBeNull();

    await call(stranger, 'syncNow');
    expect(
      await stranger.evaluate(() =>
        (window as any).db.count('notes', { includeDeleted: true }),
      ),
    ).toBe(0);
  });
}

for (const first of ['earlier', 'later'] as const) {
test(`edits made apart are merged when the ${first} edit syncs first`, async ({
  browser,
  baseURL,
}) => {
  const user = `e2e-${randomUUID()}`;
  const a = await openDevice(browser, baseURL!, user);
  const b = await openDevice(browser, baseURL!, user);
  await put(a, { id: '1', title: 'base', titleBy: 0, text: 'base', textBy: 0 });
  await expect.poll(async () => (await get(b, '1'))?.title).toBe('base');

  await call(a, 'pauseSync');
  await call(b, 'pauseSync');
  await put(b, { id: '1', title: 'base', titleBy: 0, text: 'by b', textBy: 1 });
  await put(a, { id: '1', title: 'by a', titleBy: 1, text: 'base', textBy: 0 });
  // `b` made the earlier edit, `a` the later one.
  for (const page of first === 'earlier' ? [b, a] : [a, b]) {
    await call(page, 'resumeSync');
    await expect
      .poll(async () => ((await call(page, 'getSyncStatus')) as any).pending)
      .toBe(0);
  }

  const merged = { title: 'by a', text: 'by b' };
  await expect.poll(() => get(a, '1')).toMatchObject(merged);
  await expect.poll(() => get(b, '1')).toMatchObject(merged);
  await expect
    .poll(async () => [
      ((await call(a, 'getSyncStatus')) as any).pending,
      ((await call(b, 'getSyncStatus')) as any).pending,
    ])
    .toEqual([0, 0]);
  expect(await get(a, '1')).toEqual(await get(b, '1'));
});
}

test('a large backlog arrives complete on a new device', async ({ browser, baseURL }) => {
  const user = `e2e-${randomUUID()}`;
  const a = await openDevice(browser, baseURL!, user);
  await a.evaluate(async () => {
    const { db } = window as any;
    await db.pauseSync();
    const docs = Array.from({ length: 1050 }, (_, n) => ({ id: `n${n}`, n }));
    await db.putMany('notes', docs);
    await db.putMany('notes', docs.slice(0, 50).map((d) => ({ ...d, edited: true })));
    await db.syncNow();
  });
  expect(await call(a, 'getSyncStatus')).toMatchObject({ pending: 0, lastError: null });

  const b = await openDevice(browser, baseURL!, user);
  await expect
    .poll(() => b.evaluate(() => (window as any).db.count('notes')), { timeout: 15_000 })
    .toBe(1050);
  expect((await get(b, 'n7')).edited).toBe(true);
});
