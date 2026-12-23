import type { PendingOp, RemoteChange } from '../sync/RemoteSyncAdapter.js';

export type TestDoc = PendingOp['doc'];
export type TestOp = PendingOp;

export interface PullPage {
  changes: RemoteChange[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface PushOutcome {
  applied: string[];
  conflicts: Array<{ opId: string; reason: string }>;
}

type Headers = Record<string, string>;

const REQUEST_TIMEOUT_MS = 15_000;
/** Stops a server whose cursor advances forever without reaching the end. */
const MAX_PAGES = 10_000;

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 200)}...` : flat || '(empty body)';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Speaks the sync protocol for one user and rejects malformed responses. */
export class ProtocolClient {
  /** End of the change feed as last seen by `tail()`. */
  private end: string | null = null;

  constructor(
    private readonly pushUrl: string,
    private readonly pullUrl: string,
    readonly headers: Headers,
    private readonly fetchFn: typeof fetch,
  ) {}

  as(headers: Headers): ProtocolClient {
    return new ProtocolClient(this.pushUrl, this.pullUrl, headers, this.fetchFn);
  }

  async rawPush(body: string): Promise<{ status: number; text: string }> {
    const res = await this.fetchFn(this.pushUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { status: res.status, text: await res.text() };
  }

  async rawPull(
    cursor: string | null,
    limit?: number,
  ): Promise<{ status: number; text: string }> {
    const params = new URLSearchParams();
    if (cursor !== null) params.set('cursor', cursor);
    if (limit !== undefined) params.set('limit', String(limit));
    const query = params.toString();
    const separator = this.pullUrl.includes('?') ? '&' : '?';
    const res = await this.fetchFn(
      query ? `${this.pullUrl}${separator}${query}` : this.pullUrl,
      {
        headers: this.headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    return { status: res.status, text: await res.text() };
  }

  async push(...ops: TestOp[]): Promise<PushOutcome> {
    const { status, text } = await this.rawPush(JSON.stringify({ ops }));
    const body = parseOk('Push', status, text);
    const { applied, conflicts = [] } = body;
    if (!Array.isArray(applied) || !applied.every((id) => typeof id === 'string')) {
      throw new Error(
        `Push response needs "applied" as an array of opId strings; got ${excerpt(text)}`,
      );
    }
    if (
      !Array.isArray(conflicts) ||
      !conflicts.every(
        (c) => isRecord(c) && typeof c.opId === 'string' && typeof c.reason === 'string',
      )
    ) {
      throw new Error(
        `Push response "conflicts" must be an array of { opId, reason }; got ${excerpt(text)}`,
      );
    }
    return { applied, conflicts };
  }

  async pull(cursor: string | null, limit?: number): Promise<PullPage> {
    const { status, text } = await this.rawPull(cursor, limit);
    const { changes, nextCursor, hasMore } = parseOk('Pull', status, text);
    if (!Array.isArray(changes)) {
      throw new Error(`Pull response needs a "changes" array; got ${excerpt(text)}`);
    }
    for (const change of changes) {
      if (
        !isRecord(change) ||
        typeof change.collection !== 'string' ||
        (change.kind !== 'put' && change.kind !== 'delete') ||
        !isRecord(change.doc) ||
        typeof change.doc.id !== 'string'
      ) {
        throw new Error(
          `Each change needs { collection, kind: 'put'|'delete', doc: { id, ... } }; got ${excerpt(JSON.stringify(change))}`,
        );
      }
    }
    if (nextCursor !== null && typeof nextCursor !== 'string') {
      throw new Error(
        `Pull response "nextCursor" must be a string or null; got ${JSON.stringify(nextCursor)}`,
      );
    }
    if (typeof hasMore !== 'boolean') {
      throw new Error(
        `Pull response "hasMore" must be a boolean; got ${JSON.stringify(hasMore)}`,
      );
    }
    return { changes: changes as RemoteChange[], nextCursor, hasMore };
  }

  /** Pull pages until `hasMore` is false. */
  async drain(
    from: string | null,
    limit?: number,
  ): Promise<{ changes: RemoteChange[]; cursor: string | null }> {
    const changes: RemoteChange[] = [];
    let cursor = from;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const page = await this.pull(cursor, limit);
      if (limit !== undefined && page.changes.length > limit) {
        throw new Error(
          `Pull with limit=${limit} returned ${page.changes.length} changes`,
        );
      }
      changes.push(...page.changes);
      if (!page.hasMore) return { changes, cursor: page.nextCursor };
      if (page.nextCursor === cursor || page.nextCursor === null) {
        throw new Error(
          `Pull returned hasMore=true but nextCursor did not advance (${JSON.stringify(page.nextCursor)}): a client would loop forever`,
        );
      }
      cursor = page.nextCursor;
    }
    throw new Error(`Paging did not finish after ${MAX_PAGES} pages`);
  }

  /** Move to the end of the feed and return that cursor. */
  async tail(): Promise<string | null> {
    this.end = (await this.drain(this.end)).cursor;
    return this.end;
  }
}

function parseOk(what: string, status: number, text: string): Record<string, unknown> {
  if (status !== 200) {
    throw new Error(`${what} returned HTTP ${status}, expected 200: ${excerpt(text)}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${what} did not return JSON: ${excerpt(text)}`);
  }
  if (!isRecord(body)) {
    throw new Error(`${what} must return a JSON object; got ${excerpt(text)}`);
  }
  return body;
}

/** JSON equality that ignores object key order. */
export function sameJson(a: unknown, b: unknown): boolean {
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
