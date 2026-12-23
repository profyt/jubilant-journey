/** The real app on in-memory Postgres, for the browser tests in `e2e/sync`. */
import { serve } from '@hono/node-server';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db.js';
import { ChangeEvents } from '../src/events.js';
import { connectPglite } from './pglite.js';

const db = connectPglite();
await migrate(db);
const app = createApp({
  db,
  events: await ChangeEvents.start(db),
  // One user per test and browser, so tests do not see each other's data.
  authenticate: async (request) =>
    /^Bearer (e2e-[\w-]+)$/.exec(request.headers.get('Authorization') ?? '')?.[1] ??
    null,
  corsOrigins: ['*'],
});
app.get('/health', (c) => c.text('ok'));
serve({ fetch: app.fetch, port: Number(process.env.PORT), hostname: '127.0.0.1' });
