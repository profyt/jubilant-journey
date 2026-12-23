import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { tokenAuth } from './auth.js';
import { connectPostgres, migrate } from './db.js';
import { ChangeEvents } from './events.js';

const { DATABASE_URL, SYNC_TOKENS, CORS_ORIGINS = '', PORT = '8787' } = process.env;

const authenticate = tokenAuth(SYNC_TOKENS);
if (!DATABASE_URL) throw new Error('Set DATABASE_URL (see .env.example)');

const db = connectPostgres(DATABASE_URL);
await migrate(db);
const app = createApp({
  db,
  events: await ChangeEvents.start(db),
  authenticate,
  corsOrigins: CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
});

const server = serve({ fetch: app.fetch, port: Number(PORT) }, ({ port }) =>
  console.log(`Sync server on http://localhost:${port}`),
) as Server;

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  server.close(() => void db.close());
  // Event streams never end by themselves; let short requests finish first.
  setTimeout(() => server.closeAllConnections(), 1000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
