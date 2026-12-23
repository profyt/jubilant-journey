export interface Doc {
  id: string;
  _version: number;
  _updatedAt: number;
  _deleted?: boolean;
  [field: string]: unknown;
}

/** The client also sends `seq`, `base` and `failedReason`; this server ignores them. */
export interface Op {
  opId: string;
  collection: string;
  kind: 'put' | 'delete';
  doc: Doc;
}

export interface Change {
  collection: string;
  kind: 'put' | 'delete';
  doc: Doc;
}

export interface PushResult {
  applied: string[];
  conflicts: Array<{ opId: string; reason: string }>;
}

export interface PullResult {
  changes: Change[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Answered with 400: repeating the same request cannot succeed. */
export class BadRequest extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Postgres text cannot hold NUL or unpaired surrogates; index rows are limited in size. */
function checkName(value: unknown, maxLength: number, where: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    /\0|\p{Surrogate}/u.test(value)
  ) {
    throw new BadRequest(`${where} must be a string of 1 to ${maxLength} characters`);
  }
  return value;
}

/** Validates the whole body first, so a bad op changes nothing. */
export function parsePush(body: unknown, maxOps: number): Op[] {
  if (!isRecord(body) || !Array.isArray(body.ops)) {
    throw new BadRequest('Body must be { ops: [...] }');
  }
  if (body.ops.length > maxOps) {
    throw new BadRequest(`At most ${maxOps} ops per request`);
  }
  return body.ops.map((op: unknown, i): Op => {
    const at = `ops[${i}]`;
    if (!isRecord(op)) throw new BadRequest(`${at} must be an object`);
    const { kind, doc } = op;
    const opId = checkName(op.opId, 128, `${at}.opId`);
    const collection = checkName(op.collection, 128, `${at}.collection`);
    if (kind !== 'put' && kind !== 'delete') {
      throw new BadRequest(`${at}.kind must be "put" or "delete"`);
    }
    if (!isRecord(doc)) throw new BadRequest(`${at}.doc must be an object`);
    const id = checkName(doc.id, 512, `${at}.doc.id`);
    const { _version, _updatedAt } = doc;
    if (!Number.isFinite(_version) || !Number.isFinite(_updatedAt)) {
      throw new BadRequest(`${at}.doc._version and _updatedAt must be numbers`);
    }
    const deleted = kind === 'delete' || doc._deleted === true;
    return {
      opId,
      collection,
      kind: deleted ? 'delete' : 'put',
      doc: {
        ...doc,
        id,
        _version: _version as number,
        _updatedAt: _updatedAt as number,
        ...(deleted ? { _deleted: true } : {}),
      },
    };
  });
}

/** JSON equality that ignores object key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
  );
}

/** Last write wins: `_updatedAt` first, then `_version`. */
export function compareWrites(
  incoming: Doc,
  stored: Doc,
): 'newer' | 'identical' | 'stale' {
  const order =
    incoming._updatedAt - stored._updatedAt || incoming._version - stored._version;
  if (order > 0) return 'newer';
  return order === 0 && sameJson(incoming, stored) ? 'identical' : 'stale';
}
