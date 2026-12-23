import type { RemoteChange } from '../sync/RemoteSyncAdapter.js';
import {
  sameJson,
  type ProtocolClient,
  type PushOutcome,
  type TestDoc,
  type TestOp,
} from './client.js';

export interface CheckContext {
  client: ProtocolClient;
  other: ProtocolClient | null;
  collection: string;
}

export interface Check {
  name: string;
  run(ctx: CheckContext): Promise<void>;
}

export class SkipCheck extends Error {}

function assert(condition: boolean, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

const show = (value: unknown): string => JSON.stringify(value) ?? 'undefined';

/** UUID v4 shape. `crypto.randomUUID` is missing in Node 18 and on plain http pages. */
const newId = (): string =>
  'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );

/** In the past, so servers that refuse timestamps from the future accept it. */
const T0 = Date.now() - 3_600_000;

function makeDoc(
  id: string,
  title: string,
  updatedAt = T0,
  version = 1,
): TestDoc {
  return { id, title, _version: version, _updatedAt: updatedAt };
}

function makeOp(
  { collection }: CheckContext,
  doc: TestDoc,
  kind: 'put' | 'delete' = 'put',
): TestOp {
  return { opId: newId(), collection, kind, doc };
}

function tombstone(id: string, updatedAt: number, version: number): TestDoc {
  return { ...makeDoc(id, 'deleted', updatedAt, version), _deleted: true };
}

function expectApplied(outcome: PushOutcome, op: TestOp, situation: string): void {
  const conflict = outcome.conflicts.find((c) => c.opId === op.opId);
  assert(
    outcome.applied.includes(op.opId) && !conflict,
    `${situation}: expected the opId only in "applied", got ${
      conflict ? `a conflict with reason ${show(conflict.reason)}` : show(outcome)
    }`,
  );
}

function expectStale(outcome: PushOutcome, op: TestOp, situation: string): void {
  const conflict = outcome.conflicts.find((c) => c.opId === op.opId);
  assert(
    !outcome.applied.includes(op.opId),
    `${situation}: the op was reported as applied, expected a conflict with reason "stale"`,
  );
  assert(
    conflict !== undefined,
    `${situation}: the opId is missing from the response, expected a conflict with reason "stale"`,
  );
  assert(
    conflict.reason === 'stale',
    `${situation}: expected conflict reason "stale", got ${show(conflict.reason)}`,
  );
}

const forDoc = (changes: RemoteChange[], ctx: CheckContext, id: string) =>
  changes.filter((c) => c.collection === ctx.collection && c.doc.id === id);

async function expectStored(
  ctx: CheckContext,
  from: string | null,
  expected: TestDoc,
  situation: string,
  client = ctx.client,
): Promise<void> {
  const { changes } = await client.drain(from);
  const change = forDoc(changes, ctx, expected.id).at(-1);
  assert(
    change !== undefined,
    `${situation}: pull did not return document ${expected.id} written after the cursor`,
  );
  assert(
    change.kind === 'put',
    `${situation}: expected kind "put", got ${show(change.kind)}`,
  );
  assert(
    sameJson(change.doc, expected),
    `${situation}: expected ${show(expected)}, pull returned ${show(change.doc)}`,
  );
}

/** The document must not have been given a revision after `cursor`. */
async function expectNoNewRevision(
  ctx: CheckContext,
  cursor: string | null,
  id: string,
  situation: string,
): Promise<void> {
  const { changes } = await ctx.client.drain(cursor);
  assert(
    forDoc(changes, ctx, id).length === 0,
    `${situation}: pull returned the document again, so it was given a new revision`,
  );
}

export const checks: Check[] = [
  {
    name: 'auth-required',
    async run({ client }) {
      const body = JSON.stringify({ ops: [] });
      const expect401 = async (as: ProtocolClient, situation: string) => {
        const push = await as.rawPush(body);
        assert(
          push.status === 401,
          `Push ${situation} returned HTTP ${push.status}, expected 401`,
        );
        const pull = await as.rawPull(null, 1);
        assert(
          pull.status === 401,
          `Pull ${situation} returned HTTP ${pull.status}, expected 401`,
        );
      };
      await expect401(client.as({}), 'without credentials');

      const name = Object.keys(client.headers).find(
        (key) => key.toLowerCase() === 'authorization',
      );
      if (name) {
        await expect401(
          client.as({
            ...client.headers,
            [name]: `Bearer invalid-${newId()}`,
          }),
          'with an unknown bearer token',
        );
      }
    },
  },
  {
    name: 'push-then-pull',
    async run(ctx) {
      const from = await ctx.client.tail();
      const doc: TestDoc = {
        ...makeDoc(newId(), 'Привет "quoted" \n end'),
        nested: { list: [1, 2.5, null, true], empty: {} },
      };
      // Everything a client may send, to catch servers that reject unknown fields.
      const op: TestOp = { ...makeOp(ctx, doc), seq: 1, base: null };
      expectApplied(await ctx.client.push(op), op, 'New document');
      await expectStored(ctx, from, doc, 'New document');
    },
  },
  {
    name: 'every-op-reported-once',
    async run(ctx) {
      const existing = makeOp(ctx, makeDoc(newId(), 'current', T0 + 10, 2));
      await ctx.client.push(existing);
      const ops = [
        makeOp(ctx, makeDoc(newId(), 'first')),
        makeOp(ctx, makeDoc(existing.doc.id, 'older', T0, 1)),
        makeOp(ctx, makeDoc(newId(), 'last')),
      ];
      const outcome = await ctx.client.push(...ops);
      const reported = [
        ...outcome.applied,
        ...outcome.conflicts.map((c) => c.opId),
      ];
      for (const [index, op] of ops.entries()) {
        const times = reported.filter((id) => id === op.opId).length;
        assert(
          times === 1,
          `Op ${index + 1} of 3 (${index === 1 ? 'stale' : 'new document'}) was reported ${times} times across "applied" and "conflicts", expected exactly once`,
        );
      }
      assert(
        reported.length === ops.length,
        `The response lists opIds that were not in the request: ${show(outcome)}`,
      );
    },
  },
  {
    name: 'idempotent-op',
    async run(ctx) {
      const op = makeOp(ctx, makeDoc(newId(), 'once'));
      expectApplied(await ctx.client.push(op), op, 'First push');
      const after = await ctx.client.tail();
      expectApplied(await ctx.client.push(op), op, 'Repeated push of the same opId');
      await expectNoNewRevision(ctx, after, op.doc.id, 'Repeated push of the same opId');
    },
  },
  {
    name: 'retry-after-newer-write',
    async run(ctx) {
      const from = await ctx.client.tail();
      const id = newId();
      const first = makeOp(ctx, makeDoc(id, 'first'));
      const second = makeOp(ctx, makeDoc(id, 'second', T0 + 1, 2));
      expectApplied(await ctx.client.push(first), first, 'First write');
      expectApplied(await ctx.client.push(second), second, 'Newer write');
      expectApplied(
        await ctx.client.push(first),
        first,
        'Retry of an op that was applied before a newer write (remember applied opIds)',
      );
      await expectStored(ctx, from, second.doc, 'After retrying the old op');
    },
  },
  {
    name: 'stale-write-rejected',
    async run(ctx) {
      const from = await ctx.client.tail();
      const id = newId();
      const current = makeOp(ctx, makeDoc(id, 'current', T0 + 10, 2));
      const older = makeOp(ctx, makeDoc(id, 'older', T0, 1));
      expectApplied(await ctx.client.push(current), current, 'First write');
      expectStale(await ctx.client.push(older), older, 'Write with an older _updatedAt');
      await expectStored(ctx, from, current.doc, 'After a stale write');
    },
  },
  {
    name: 'last-write-wins-order',
    async run(ctx) {
      const from = await ctx.client.tail();
      const id = newId();
      const write = async (title: string, at: number, version: number) => {
        const op = makeOp(ctx, makeDoc(id, title, at, version));
        return { op, outcome: await ctx.client.push(op) };
      };
      await write('base', T0, 5);
      const higherVersion = await write('higher version', T0, 6);
      expectApplied(
        higherVersion.outcome,
        higherVersion.op,
        'Same _updatedAt, higher _version',
      );
      const lowerVersion = await write('lower version', T0, 4);
      expectStale(
        lowerVersion.outcome,
        lowerVersion.op,
        'Same _updatedAt, lower _version',
      );
      const later = await write('later', T0 + 1, 1);
      expectApplied(
        later.outcome,
        later.op,
        'Newer _updatedAt, lower _version (_updatedAt is compared first)',
      );
      const earlier = await write('earlier', T0, 99);
      expectStale(
        earlier.outcome,
        earlier.op,
        'Older _updatedAt, higher _version (_updatedAt is compared first)',
      );
      await expectStored(ctx, from, later.op.doc, 'After all writes');
    },
  },
  {
    name: 'stale-op-not-remembered',
    async run(ctx) {
      const id = newId();
      await ctx.client.push(makeOp(ctx, makeDoc(id, 'current', T0 + 10, 2)));
      const stale = makeOp(ctx, makeDoc(id, 'older', T0, 1));
      expectStale(await ctx.client.push(stale), stale, 'Stale op');
      expectStale(
        await ctx.client.push(stale),
        stale,
        'Same stale op pushed again (do not record a rejected opId as applied)',
      );
    },
  },
  {
    name: 'tie-identical-content',
    async run(ctx) {
      const id = newId();
      const op = makeOp(ctx, { ...makeDoc(id, 'same'), nested: { a: 1, b: 2 } });
      await ctx.client.push(op);
      const after = await ctx.client.tail();
      const again = makeOp(ctx, {
        nested: { b: 2, a: 1 },
        _updatedAt: T0,
        _version: 1,
        title: 'same',
        id,
      });
      const situation =
        'New opId with equal _updatedAt, _version and content (keys in another order)';
      expectApplied(await ctx.client.push(again), again, situation);
      await expectNoNewRevision(ctx, after, id, situation);
    },
  },
  {
    name: 'tie-different-content',
    async run(ctx) {
      const from = await ctx.client.tail();
      const id = newId();
      const op = makeOp(ctx, makeDoc(id, 'stored'));
      await ctx.client.push(op);
      const rival = makeOp(ctx, makeDoc(id, 'rival'));
      expectStale(
        await ctx.client.push(rival),
        rival,
        'Equal _updatedAt and _version but different content',
      );
      await expectStored(ctx, from, op.doc, 'After the tie');
    },
  },
  {
    name: 'delete-leaves-tombstone',
    async run(ctx) {
      const id = newId();
      const put = makeOp(ctx, makeDoc(id, 'alive'));
      await ctx.client.push(put);
      const afterPut = await ctx.client.tail();
      const del = makeOp(ctx, tombstone(id, T0 + 10, 2), 'delete');
      expectApplied(await ctx.client.push(del), del, 'Delete');

      const { changes } = await ctx.client.drain(afterPut);
      const change = forDoc(changes, ctx, id).at(-1);
      assert(
        change !== undefined,
        'Pull did not return the deleted document: other devices would keep it. Store a tombstone instead of removing the row',
      );
      assert(
        change.kind === 'delete' && change.doc._deleted === true,
        `A deleted document must be pulled as kind "delete" with doc._deleted true, got kind ${show(change.kind)} and _deleted ${show(change.doc._deleted)}`,
      );

      const late = makeOp(ctx, makeDoc(id, 'late', T0 + 5, 2));
      expectStale(await ctx.client.push(late), late, 'Put older than the delete');

      const revived = makeOp(ctx, makeDoc(id, 'revived', T0 + 20, 3));
      expectApplied(await ctx.client.push(revived), revived, 'Put newer than the delete');
      await expectStored(ctx, afterPut, revived.doc, 'Put newer than the delete');
    },
  },
  {
    name: 'order-within-push',
    async run(ctx) {
      const from = await ctx.client.tail();
      const id = newId();
      const ops = [
        makeOp(ctx, makeDoc(id, 'one', T0, 1)),
        makeOp(ctx, tombstone(id, T0 + 1, 2), 'delete'),
        makeOp(ctx, makeDoc(id, 'three', T0 + 2, 3)),
      ];
      const outcome = await ctx.client.push(...ops);
      for (const [index, op] of ops.entries()) {
        expectApplied(
          outcome,
          op,
          `Op ${index + 1} of 3 on one document in a single push (apply ops in array order)`,
        );
      }
      await expectStored(ctx, from, ops[2]!.doc, 'After three ops in one push');
    },
  },
  {
    name: 'paging-complete',
    async run(ctx) {
      const from = await ctx.client.tail();
      const ids = Array.from({ length: 100 }, newId);
      const ops = ids.map((id) => makeOp(ctx, makeDoc(id, 'page')));
      const outcome = await ctx.client.push(...ops);
      assert(
        outcome.applied.length === ops.length,
        `A push of 100 new documents (the client's default batch) applied ${outcome.applied.length}`,
      );
      const { changes } = await ctx.client.drain(from, 7);
      const counts = ids.map((id) => forDoc(changes, ctx, id).length);
      const missing = counts.filter((n) => n === 0).length;
      const repeated = counts.filter((n) => n > 1).length;
      assert(
        missing === 0,
        `Paging with limit=7 until hasMore=false missed ${missing} of 100 documents`,
      );
      assert(
        repeated === 0,
        `Paging with limit=7 returned ${repeated} unchanged documents more than once: return only revisions greater than the cursor`,
      );
    },
  },
  {
    name: 'paging-during-writes',
    async run(ctx) {
      const from = await ctx.client.tail();
      const ids = Array.from({ length: 6 }, newId);
      await ctx.client.push(...ids.map((id) => makeOp(ctx, makeDoc(id, 'before'))));
      const first = await ctx.client.pull(from, 2);
      assert(
        first.hasMore,
        'Pull with limit=2 returned hasMore=false although more documents follow',
      );
      const updates = [ids[0]!, ids[5]!].map((id) =>
        makeOp(ctx, makeDoc(id, 'after', T0 + 1, 2)),
      );
      await ctx.client.push(...updates);
      const rest = await ctx.client.drain(first.nextCursor, 2);
      const seen = [...first.changes, ...rest.changes];
      for (const id of ids) {
        const expected = id === ids[0] || id === ids[5] ? 'after' : 'before';
        const latest = forDoc(seen, ctx, id).at(-1);
        assert(
          latest?.doc.title === expected,
          latest
            ? `A document updated between two pages was not delivered in its new state (got ${show(latest.doc.title)})`
            : 'A document was skipped because another one was updated between two pages: page by revision, not by offset',
        );
      }
    },
  },
  {
    name: 'cursor-echo',
    async run(ctx) {
      // Someone else may be writing to a shared dev server, so allow retries.
      for (let attempt = 0; attempt < 5; attempt++) {
        const cursor = await ctx.client.tail();
        const page = await ctx.client.pull(cursor);
        if (page.changes.length > 0) continue;
        assert(
          page.nextCursor === cursor,
          `Pull with no new changes must return the given cursor ${show(cursor)}, got ${show(page.nextCursor)}`,
        );
        assert(!page.hasMore, 'Pull with no changes returned hasMore=true');
        return;
      }
      throw new Error(
        'Pull from the end cursor kept returning changes: return only revisions greater than the cursor (or stop other writers and rerun)',
      );
    },
  },
  {
    name: 'concurrent-pushes-not-missed',
    async run(ctx) {
      let cursor = await ctx.client.tail();
      const ops = Array.from({ length: 40 }, () =>
        makeOp(ctx, makeDoc(newId(), 'concurrent')),
      );
      let writing = true;
      const pushes = Promise.all(
        ops.map(async (op) =>
          expectApplied(await ctx.client.push(op), op, 'Concurrent push'),
        ),
      ).finally(() => {
        writing = false;
      });
      const seen = new Set<string>();
      const read = async () => {
        const page = await ctx.client.drain(cursor);
        cursor = page.cursor;
        for (const change of page.changes) seen.add(change.doc.id);
      };
      const reader = (async () => {
        while (writing) await read();
      })();
      await Promise.all([pushes, reader]);
      await read();
      const missed = ops.filter((op) => !seen.has(op.doc.id)).length;
      assert(
        missed === 0,
        `A client pulling during 40 concurrent pushes never received ${missed} documents: a lower revision became visible after a higher one. Allocate revisions under a per-user lock held until commit`,
      );
    },
  },
  {
    name: 'concurrent-same-op',
    async run(ctx) {
      const from = await ctx.client.tail();
      const op = makeOp(ctx, makeDoc(newId(), 'raced'));
      const outcomes = await Promise.all(
        Array.from({ length: 5 }, () => ctx.client.push(op)),
      );
      for (const outcome of outcomes) {
        expectApplied(outcome, op, 'The same op pushed 5 times at once');
      }
      await expectStored(ctx, from, op.doc, 'The same op pushed 5 times at once');
    },
  },
  {
    name: 'malformed-push-rejected',
    async run(ctx) {
      const from = await ctx.client.tail();
      const valid = () => makeOp(ctx, makeDoc(newId(), 'must not be stored'));
      const broken = (patch: Record<string, unknown>) => ({ ...valid(), ...patch });
      const brokenDoc = (patch: Record<string, unknown>) =>
        broken({ doc: { ...makeDoc(newId(), 'bad'), ...patch } });
      const cases: Array<[string, string]> = [
        ['invalid JSON', '{"ops": ['],
        ['a body without "ops"', '{}'],
        ['"ops" that is not an array', '{"ops": {}}'],
        ...(
          [
            ['an op that is null', null],
            ['an op without opId', broken({ opId: undefined })],
            ['an op without collection', broken({ collection: undefined })],
            ['an op with an unknown kind', broken({ kind: 'upsert' })],
            ['an op without doc', broken({ doc: undefined })],
            ['a doc without id', brokenDoc({ id: undefined })],
            ['a doc with a non-numeric _updatedAt', brokenDoc({ _updatedAt: 'now' })],
            ['a doc without _version', brokenDoc({ _version: undefined })],
          ] as Array<[string, unknown]>
        ).map(([label, op]): [string, string] => [
          `a valid op followed by ${label}`,
          JSON.stringify({ ops: [valid(), op] }),
        ]),
      ];
      const wrong: string[] = [];
      for (const [label, body] of cases) {
        const { status } = await ctx.client.rawPush(body);
        if (status !== 400) wrong.push(`${label} returned HTTP ${status}`);
      }
      assert(wrong.length === 0, `Expected HTTP 400: ${wrong.join('; ')}`);
      const { changes } = await ctx.client.drain(from);
      assert(
        !changes.some((c) => c.doc.title === 'must not be stored'),
        'A push rejected with 400 still stored its valid ops: validate the whole body before writing',
      );
    },
  },
  {
    name: 'invalid-cursor-rejected',
    async run({ client }) {
      const { status } = await client.rawPull('!not a cursor!');
      assert(
        status === 400,
        `Pull with a cursor the server never issued returned HTTP ${status}, expected 400`,
      );
    },
  },
  {
    name: 'user-isolation',
    async run(ctx) {
      const { client, other } = ctx;
      if (!other) {
        throw new SkipCheck('Pass otherUserHeaders to test isolation between users');
      }
      const mineFrom = await client.tail();
      const theirsFrom = await other.tail();
      const mine = makeOp(ctx, makeDoc(newId(), 'mine', T0 + 10, 2));
      await client.push(mine);
      const leaked = forDoc((await other.drain(theirsFrom)).changes, ctx, mine.doc.id);
      assert(
        leaked.length === 0,
        "The second user pulled the first user's document (check that the two credentials belong to different users)",
      );
      // Same collection, id and opId, but older: only shared state can affect it.
      const theirs = { ...mine, doc: makeDoc(mine.doc.id, 'theirs', T0, 1) };
      expectApplied(
        await other.push(theirs),
        theirs,
        "Second user's document with the same id as the first user's newer one",
      );
      await expectStored(
        ctx,
        theirsFrom,
        theirs.doc,
        "Second user's document with the same id and opId (scope opIds per user)",
        other,
      );
      await expectStored(
        ctx,
        mineFrom,
        mine.doc,
        "First user's document after the second user wrote the same id",
      );
    },
  },
];
