# worker-sync-db: reference sync server

A small server for the `worker-sync-db` sync protocol: Hono, TypeScript and Postgres. Use it as a starting point, or as a model for the same endpoints in your own stack.

| Endpoint | Purpose |
|----------|---------|
| `POST /sync/push` | Store writes: last write wins, each `opId` applied once |
| `GET /sync/pull?cursor=&limit=` | Changes after a cursor, in pages |
| `GET /sync/events` | Event stream that says "pull now", without document contents |

## Run

Needs Node 22.12+ and Docker (or any Postgres). In this directory of a repository checkout:

```bash
npm install
cp .env.example .env     # then fill in the password and SYNC_TOKENS
docker compose up -d --wait
npm start                # http://localhost:8787
```

`SYNC_TOKENS` maps development tokens to users, for example `<random token>:alice,<another token>:bob`. The server does not start without it. Migrations in `migrations/` are applied at startup.

## Connect the client

```typescript
const db = await createDatabase({
  schema,
  dbName: 'my-app',
  sharedWorker: sharedWorkerUrl,
  dedicatedWorker: dedicatedWorkerUrl,
  remote: {
    pushUrl: 'http://localhost:8787/sync/push',
    pullUrl: 'http://localhost:8787/sync/pull',
    eventsUrl: 'http://localhost:8787/sync/events',
    headers: { Authorization: `Bearer ${token}` },
    // For tokens that expire, use getHeaders instead of headers.
  },
});
```

Add your app's origin to `CORS_ORIGINS`.

## Replace the authentication

`src/auth.ts` holds one function type: `authenticate(request)` returns a user id, or `null` for a 401. Pass your own to `createApp` in `src/index.ts`, for example one that verifies a JWT and returns its subject. All data is stored per returned id, so it must be stable and must come from a verified credential.

## Check it

```bash
npm test                 # in-memory Postgres (PGlite), no Docker
TEST_DATABASE_URL=postgres://... npm test   # also with real concurrent connections
```

The second form leaves test users behind in that database. The tests include the protocol conformance kit, which you can also run against a server you wrote yourself:

```bash
npx worker-sync-db-conformance \
  --push http://localhost:8787/sync/push \
  --pull http://localhost:8787/sync/pull \
  --header "Authorization: Bearer $TOKEN" \
  --other-header "Authorization: Bearer $OTHER_TOKEN"
```

It writes test documents and does not remove them.

## How it works

Each push locks the user's row in `sync_users` until it commits and numbers its writes from there. Revisions therefore become visible in order, and a client that pages by revision cannot miss one. A plain sequence would not guarantee that.

## Limitations

- Documents are stored as JSON without checking them against your schema. Users have no shared data and no roles.
- Last write wins uses the clocks of the devices. A device with a clock in the future wins until others catch up.
- Tombstones and applied `opId`s are kept forever. Deleting old rows from `sync_applied_ops` is safe once no client can still retry them.
- Restoring an older database makes newer cursors invalid: pull answers 400 until the client's local data is reset.
- A push is limited to 500 ops and 5 MB (`src/app.ts`). There is no rate limit and no cap on open event streams.
- An open event stream is not closed when its token is revoked.
