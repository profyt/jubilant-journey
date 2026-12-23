import type { Database } from './db.js';
import {
  BadRequest,
  compareWrites,
  type Change,
  type Doc,
  type Op,
  type PullResult,
  type PushResult,
} from './protocol.js';

const MAX_BIGINT = 2n ** 63n - 1n;

const keyOf = (collection: string, id: string) => JSON.stringify([collection, id]);

export async function push(
  db: Database,
  userId: string,
  ops: Op[],
): Promise<PushResult> {
  return db.transaction(async (tx) => {
    // Creates the user's row or locks it until commit. All pushes of one user
    // run one after another, so revisions become visible in order.
    const [user] = await tx.query<{ rev: string }>(
      `INSERT INTO sync_users (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO UPDATE SET rev = sync_users.rev
       RETURNING rev::text AS rev`,
      [userId],
    );
    let rev = BigInt(user!.rev);

    const known = await tx.query<{ op_id: string }>(
      `SELECT op_id FROM sync_applied_ops
       WHERE user_id = $1 AND op_id = ANY($2::text[])`,
      [userId, ops.map((op) => op.opId)],
    );
    const stored = await tx.query<{ collection: string; id: string; doc: Doc }>(
      `SELECT collection, id, doc FROM sync_docs
       WHERE user_id = $1
         AND (collection, id) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
      [userId, ops.map((op) => op.collection), ops.map((op) => op.doc.id)],
    );

    const docs = new Map(stored.map((row) => [keyOf(row.collection, row.id), row.doc]));
    const applied = new Set(known.map((row) => row.op_id));
    const conflicts = new Map<string, string>();
    const newOpIds: string[] = [];
    const writes = new Map<string, { op: Op; rev: bigint }>();

    for (const op of ops) {
      if (applied.has(op.opId) || conflicts.has(op.opId)) continue;
      const key = keyOf(op.collection, op.doc.id);
      const current = docs.get(key);
      const order = current ? compareWrites(op.doc, current) : 'newer';
      if (order === 'stale') {
        // Not remembered, so a retry is judged again.
        conflicts.set(op.opId, 'stale');
        continue;
      }
      applied.add(op.opId);
      newOpIds.push(op.opId);
      if (order === 'newer') {
        rev += 1n;
        docs.set(key, op.doc);
        writes.set(key, { op, rev });
      }
    }

    if (newOpIds.length > 0) {
      await tx.query(
        `INSERT INTO sync_applied_ops (user_id, op_id)
         SELECT $1, unnest($2::text[])`,
        [userId, newOpIds],
      );
    }
    if (writes.size > 0) {
      const rows = [...writes.values()];
      await tx.query(
        `INSERT INTO sync_docs (user_id, collection, id, rev, deleted, doc)
         SELECT $1, w.collection, w.id, w.rev::bigint, w.deleted::boolean, w.doc::json
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
           AS w (collection, id, rev, deleted, doc)
         ON CONFLICT (user_id, collection, id)
         DO UPDATE SET rev = excluded.rev, deleted = excluded.deleted, doc = excluded.doc`,
        [
          userId,
          rows.map(({ op }) => op.collection),
          rows.map(({ op }) => op.doc.id),
          rows.map((row) => String(row.rev)),
          rows.map(({ op }) => String(op.kind === 'delete')),
          rows.map(({ op }) => JSON.stringify(op.doc)),
        ],
      );
      await tx.query('UPDATE sync_users SET rev = $2::bigint WHERE user_id = $1', [
        userId,
        String(rev),
      ]);
      // Delivered to listeners only if this transaction commits.
      await tx.query("SELECT pg_notify('sync_changes', $1)", [userId]);
    }

    return {
      applied: [...new Set(ops.map((op) => op.opId))].filter((id) => applied.has(id)),
      conflicts: [...conflicts].map(([opId, reason]) => ({ opId, reason })),
    };
  });
}

export async function pull(
  db: Database,
  userId: string,
  cursor: string | null,
  limit: number,
): Promise<PullResult> {
  if (cursor !== null && (!/^\d{1,19}$/.test(cursor) || BigInt(cursor) > MAX_BIGINT)) {
    throw new BadRequest('Invalid cursor');
  }
  const rows = await db.query<{
    position: string;
    deleted: boolean;
    collection: string;
    doc: Doc;
  }>(
    `SELECT rev::text AS position, deleted, collection, doc
     FROM sync_docs
     WHERE user_id = $1 AND rev > $2::bigint
     ORDER BY rev
     LIMIT $3::integer`,
    [userId, cursor ?? '0', limit + 1],
  );
  if (rows.length === 0 && cursor !== null) {
    // A cursor from another database would otherwise hide every change up to it.
    const [user] = await db.query<{ rev: string }>(
      'SELECT rev::text AS rev FROM sync_users WHERE user_id = $1',
      [userId],
    );
    if (BigInt(cursor) > BigInt(user?.rev ?? 0)) throw new BadRequest('Unknown cursor');
  }
  const page = rows.slice(0, limit);
  return {
    changes: page.map(
      ({ collection, deleted, doc }): Change => ({
        collection,
        kind: deleted ? 'delete' : 'put',
        doc,
      }),
    ),
    nextCursor: page.at(-1)?.position ?? cursor,
    hasMore: rows.length > limit,
  };
}
