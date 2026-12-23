import { describe, expect, it } from 'vitest';
import {
  runConformance,
  type ConformanceOptions,
} from '../src/conformance/index.js';

/** Each fault breaks one protocol rule of the otherwise correct server below. */
type Fault =
  | 'open-access'
  | 'accepts-any-token'
  | 'loses-fields'
  | 'omits-conflicts'
  | 'reapplies-ops'
  | 'forgets-ops'
  | 'last-arrival-wins'
  | 'wrong-reason'
  | 'version-before-time'
  | 'remembers-stale-ops'
  | 'tie-new-revision'
  | 'tie-key-order'
  | 'tie-overwrites'
  | 'hard-delete'
  | 'reverse-order'
  | 'stops-early'
  | 'repeats-last'
  | 'cursor-stuck'
  | 'offset-paging'
  | 'null-cursor-at-end'
  | 'cursor-when-empty'
  | 'late-commit'
  | 'op-check-race'
  | 'partial-malformed'
  | 'malformed-500'
  | 'ignores-bad-cursor'
  | 'shared-documents'
  | 'shared-op-ids';

interface Doc {
  id: string;
  _version: number;
  _updatedAt: number;
  _deleted?: boolean;
  [field: string]: unknown;
}
interface Op {
  opId: string;
  collection: string;
  kind: 'put' | 'delete';
  doc: Doc;
}
interface UserState {
  rev: number;
  docs: Map<string, { rev: number; op: Op }>;
  opIds: Set<string>;
}

const USERS: Record<string, string> = {
  'Bearer alice-token': 'alice',
  'Bearer bob-token': 'bob',
};

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

const isValid = (op: Op | null): boolean =>
  typeof op?.opId === 'string' &&
  typeof op.collection === 'string' &&
  (op.kind === 'put' || op.kind === 'delete') &&
  typeof op.doc?.id === 'string' &&
  typeof op.doc._version === 'number' &&
  typeof op.doc._updatedAt === 'number';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createServer(fault?: Fault): typeof fetch {
  const users = new Map<string, UserState>();
  const state = (user: string): UserState => {
    let found = users.get(user);
    if (!found) {
      found = { rev: 0, docs: new Map(), opIds: new Set() };
      users.set(user, found);
    }
    return found;
  };

  async function push(user: string, body: string): Promise<Response> {
    let ops: Op[];
    try {
      ops = (JSON.parse(body) as { ops: Op[] }).ops;
      if (!Array.isArray(ops)) throw new Error('ops');
    } catch {
      return new Response('bad body', { status: fault === 'malformed-500' ? 500 : 400 });
    }
    const valid = ops.every(isValid);
    if (!valid && fault !== 'partial-malformed') {
      return new Response('bad op', { status: 400 });
    }

    const { docs } = state(fault === 'shared-documents' ? 'everyone' : user);
    const counter = state(fault === 'shared-documents' ? 'everyone' : user);
    const { opIds } = state(fault === 'shared-op-ids' ? 'everyone' : user);
    const applied: string[] = [];
    const conflicts: Array<{ opId: string; reason: string }> = [];

    for (const op of fault === 'reverse-order' ? [...ops].reverse() : ops) {
      if (!isValid(op)) continue;
      if (opIds.has(op.opId) && fault !== 'reapplies-ops' && fault !== 'forgets-ops') {
        applied.push(op.opId);
        continue;
      }
      const key = `${op.collection}/${op.doc.id}`;
      const stored = docs.get(key)?.op;
      const time = stored ? op.doc._updatedAt - stored.doc._updatedAt : 1;
      const version = stored ? op.doc._version - stored.doc._version : 1;
      let order = fault === 'version-before-time' ? version || time : time || version;
      if (fault === 'last-arrival-wins') order = 1;
      if (fault === 'reapplies-ops' && opIds.has(op.opId)) order = 1;

      if (stored && order === 0) {
        const same =
          fault === 'tie-key-order'
            ? JSON.stringify(stored.doc) === JSON.stringify(op.doc)
            : canonical(stored.doc) === canonical(op.doc);
        if (same && fault !== 'tie-new-revision') {
          applied.push(op.opId);
          opIds.add(op.opId);
          continue;
        }
        order = same || fault === 'tie-overwrites' ? 1 : -1;
      }
      if (order < 0) {
        if (fault === 'remembers-stale-ops') opIds.add(op.opId);
        if (fault !== 'omits-conflicts') {
          conflicts.push({
            opId: op.opId,
            reason: fault === 'wrong-reason' ? 'version mismatch' : 'stale',
          });
        }
        continue;
      }

      const rev = ++counter.rev;
      if (fault === 'late-commit') await sleep(rev % 2 ? 15 : 0);
      if (fault === 'op-check-race') {
        await sleep(2);
        if (opIds.has(op.opId)) return new Response('duplicate key', { status: 500 });
      }
      opIds.add(op.opId);
      applied.push(op.opId);
      if (fault === 'hard-delete' && op.kind === 'delete') {
        docs.delete(key);
        continue;
      }
      const doc =
        fault === 'loses-fields' ? { ...op.doc, nested: undefined } : op.doc;
      docs.set(key, { rev, op: { ...op, doc } });
    }
    return Response.json(
      { applied, conflicts },
      { status: valid ? 200 : 400 },
    );
  }

  function pull(user: string, url: URL): Response {
    const { docs } = state(fault === 'shared-documents' ? 'everyone' : user);
    const given = url.searchParams.get('cursor');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 200);
    if (given !== null && !/^\d+$/.test(given) && fault !== 'ignores-bad-cursor') {
      return new Response('bad cursor', { status: 400 });
    }
    const after = Number(given ?? 0) || 0;
    const all = [...docs.values()].sort((a, b) => a.rev - b.rev);
    const newer =
      fault === 'offset-paging'
        ? all.slice(after)
        : all.filter(({ rev }) => (fault === 'repeats-last' ? rev >= after : rev > after));
    const page = newer.slice(0, limit);
    const last = page.at(-1);

    let nextCursor = last ? String(last.rev) : given;
    if (fault === 'offset-paging' && last) nextCursor = String(after + page.length);
    if (fault === 'null-cursor-at-end' && !last) nextCursor = null;
    if (fault === 'cursor-when-empty' && !last) nextCursor = given ?? '0';
    if (fault === 'cursor-stuck' && newer.length > limit) nextCursor = given;
    return Response.json({
      changes: page.map(({ op }) => ({
        collection: op.collection,
        kind: op.kind,
        doc: op.doc,
      })),
      nextCursor,
      hasMore: newer.length > limit && fault !== 'stops-early',
    });
  }

  return async (input, init) => {
    const request = new Request(input, init);
    await sleep(0);
    const authorization = request.headers.get('Authorization');
    let user = USERS[authorization ?? ''];
    if (fault === 'open-access') user ??= 'alice';
    if (fault === 'accepts-any-token' && authorization) user ??= 'alice';
    if (!user) return new Response('unauthorized', { status: 401 });
    return request.method === 'POST'
      ? push(user, await request.text())
      : pull(user, new URL(request.url));
  };
}

const run = (fetchFn: typeof fetch, options: Partial<ConformanceOptions> = {}) =>
  runConformance({
    pushUrl: 'http://sync.test/push',
    pullUrl: 'http://sync.test/pull',
    headers: { Authorization: 'Bearer alice-token' },
    otherUserHeaders: { Authorization: 'Bearer bob-token' },
    fetch: fetchFn,
    ...options,
  });

describe('conformance kit', () => {
  it('passes a correct server, and again once it holds data', async () => {
    const server = createServer();
    for (let i = 0; i < 2; i++) {
      const report = await run(server);
      expect(report.results.filter((r) => r.status !== 'pass')).toEqual([]);
      expect(report.passed).toBe(true);
    }
  });

  it('skips isolation without a second user', async () => {
    const report = await run(createServer(), { otherUserHeaders: undefined });
    expect(report.passed).toBe(true);
    expect(report.results.filter((r) => r.status === 'skip').map((r) => r.name)).toEqual([
      'user-isolation',
    ]);
  });

  it('reports an unreachable server once and skips the rest', async () => {
    const report = await run(async () => {
      throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') });
    });
    expect(report.passed).toBe(false);
    expect(report.results.filter((r) => r.status === 'fail')).toEqual([
      { name: 'initial-pull', status: 'fail', detail: 'fetch failed (ECONNREFUSED)' },
    ]);
  });

  const expected: Record<Fault, string> = {
    'open-access': 'auth-required',
    'accepts-any-token': 'auth-required',
    'loses-fields': 'push-then-pull',
    'omits-conflicts': 'every-op-reported-once',
    'reapplies-ops': 'idempotent-op',
    'forgets-ops': 'retry-after-newer-write',
    'last-arrival-wins': 'stale-write-rejected',
    'wrong-reason': 'stale-write-rejected',
    'version-before-time': 'last-write-wins-order',
    'remembers-stale-ops': 'stale-op-not-remembered',
    'tie-new-revision': 'tie-identical-content',
    'tie-key-order': 'tie-identical-content',
    'tie-overwrites': 'tie-different-content',
    'hard-delete': 'delete-leaves-tombstone',
    'reverse-order': 'order-within-push',
    'stops-early': 'paging-complete',
    'repeats-last': 'paging-complete',
    'cursor-stuck': 'paging-complete',
    'offset-paging': 'paging-during-writes',
    'null-cursor-at-end': 'cursor-echo',
    'cursor-when-empty': 'initial-pull',
    'late-commit': 'concurrent-pushes-not-missed',
    'op-check-race': 'concurrent-same-op',
    'partial-malformed': 'malformed-push-rejected',
    'malformed-500': 'malformed-push-rejected',
    'ignores-bad-cursor': 'invalid-cursor-rejected',
    'shared-documents': 'user-isolation',
    'shared-op-ids': 'user-isolation',
  };

  it.concurrent.each(Object.entries(expected) as Array<[Fault, string]>)(
    'detects %s',
    async (fault, check) => {
      const report = await run(createServer(fault));
      const failed = report.results.filter((r) => r.status === 'fail');
      expect(failed.map((r) => r.name)).toContain(check);
      expect(report.passed).toBe(false);
    },
  );

  it('covers every check with at least one broken server', async () => {
    const { results } = await run(createServer());
    expect(new Set(Object.values(expected))).toEqual(new Set(results.map((r) => r.name)));
  });
});
