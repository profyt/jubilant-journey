import { checks, SkipCheck, type CheckContext } from './checks.js';
import { ProtocolClient } from './client.js';

export interface ConformanceOptions {
  pushUrl: string;
  pullUrl: string;
  /** Credentials of a test user, e.g. `{ Authorization: 'Bearer ...' }`. */
  headers: Record<string, string>;
  /** Credentials of a second user. Without them the isolation check is skipped. */
  otherUserHeaders?: Record<string, string>;
  /** Collection the test documents are written to. Default `conformance`. */
  collection?: string;
  fetch?: typeof fetch;
}

export interface ConformanceResult {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  detail?: string;
}

export interface ConformanceReport {
  /** True when no check failed. Skipped checks do not count as failures. */
  passed: boolean;
  results: ConformanceResult[];
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  return cause instanceof Error && cause.message
    ? `${error.message} (${cause.message})`
    : error.message;
}

/**
 * Check a running sync server against the worker-sync-db protocol.
 *
 * Writes test documents with random ids and does not remove them: use a
 * development server and test users.
 */
export async function runConformance(
  options: ConformanceOptions,
): Promise<ConformanceReport> {
  const fetchFn: typeof fetch = (input, init) =>
    (options.fetch ?? globalThis.fetch)(input, init);
  const client = new ProtocolClient(
    options.pushUrl,
    options.pullUrl,
    options.headers,
    fetchFn,
  );
  const ctx: CheckContext = {
    client,
    other: options.otherUserHeaders ? client.as(options.otherUserHeaders) : null,
    collection: options.collection ?? 'conformance',
  };

  const results: ConformanceResult[] = [];
  const record = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      results.push({ name, status: 'pass' });
    } catch (error) {
      results.push({
        name,
        status: error instanceof SkipCheck ? 'skip' : 'fail',
        detail: describe(error),
      });
    }
  };

  // Nothing else can be judged when the server cannot be read at all.
  let readable = false;
  await record('initial-pull', async () => {
    const page = await client.pull(null);
    await client.tail();
    readable = true;
    if (page.changes.length === 0 && page.nextCursor !== null) {
      throw new Error(
        `Pull without a cursor and without changes must return nextCursor null, got ${JSON.stringify(page.nextCursor)}`,
      );
    }
  });
  for (const check of checks) {
    if (readable) {
      await record(check.name, () => check.run(ctx));
    } else {
      results.push({
        name: check.name,
        status: 'skip',
        detail: 'Not run because initial-pull failed',
      });
    }
  }

  return { passed: results.every((r) => r.status !== 'fail'), results };
}
