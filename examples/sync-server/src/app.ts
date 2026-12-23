import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { Authenticate } from './auth.js';
import type { Database } from './db.js';
import type { ChangeEvents } from './events.js';
import { BadRequest, parsePush } from './protocol.js';
import { pull, push } from './storage.js';

const MAX_OPS = 500;
const DEFAULT_PAGE = 200;
const MAX_PAGE = 1000;

export interface AppOptions {
  db: Database;
  events: ChangeEvents;
  authenticate: Authenticate;
  /** Exact origins, e.g. `https://app.example.com`; `*` allows any. */
  corsOrigins?: string[];
  maxBodyBytes?: number;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PAGE;
  if (!/^[1-9]\d*$/.test(value)) throw new BadRequest('limit must be a positive integer');
  return Math.min(Number(value), MAX_PAGE);
}

export function createApp({
  db,
  events,
  authenticate,
  corsOrigins = [],
  maxBodyBytes = 5 * 1024 * 1024,
}: AppOptions) {
  const app = new Hono<{ Variables: { userId: string } }>();

  // First, so that preflights need no token and error responses stay readable.
  app.use(
    '/sync/*',
    cors({
      origin: (origin) =>
        corsOrigins.includes('*') || corsOrigins.includes(origin) ? origin : null,
      allowMethods: ['GET', 'POST'],
      // Without a list, the headers a preflight asks for are allowed: apps may
      // add their own through the client's `headers` option.
      maxAge: 600,
    }),
  );

  app.use('/sync/*', async (c, next) => {
    const userId = await authenticate(c.req.raw);
    if (userId === null) return c.json({ error: 'Unauthorized' }, 401);
    c.set('userId', userId);
    c.header('Cache-Control', 'no-store');
    await next();
  });

  app.post(
    '/sync/push',
    bodyLimit({
      maxSize: maxBodyBytes,
      onError: (c) => c.json({ error: `Body exceeds ${maxBodyBytes} bytes` }, 413),
    }),
    async (c) => {
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch (error) {
        if (error instanceof SyntaxError) throw new BadRequest('Body is not valid JSON');
        throw error;
      }
      return c.json(await push(db, c.get('userId'), parsePush(body, MAX_OPS)));
    },
  );

  app.get('/sync/pull', async (c) => {
    const cursor = c.req.query('cursor') || null;
    const limit = parseLimit(c.req.query('limit'));
    return c.json(await pull(db, c.get('userId'), cursor, limit));
  });

  app.get('/sync/events', (c) => {
    c.header('Content-Type', 'text/event-stream');
    // Tells nginx and similar proxies not to hold the events back.
    c.header('X-Accel-Buffering', 'no');
    return c.body(events.stream(c.get('userId')));
  });

  app.onError((error, c) => {
    if (error instanceof BadRequest) return c.json({ error: error.message }, 400);
    console.error(error);
    return c.json({ error: 'Internal error' }, 500);
  });

  return app;
}
