import { useCallback, useEffect, useRef, useState } from 'react';
import { applyClientQueryOptions } from '../client/applyClientQuery.js';
import type { DatabaseClient } from '../client/createDatabase.js';
import type { CollectionSchema, InferDoc, QueryOptions } from '../shared/schema.js';
import { resolveDatabase, useDatabaseContext } from './DatabaseProvider.js';

export interface UseQueryResult<T> {
  data: T[];
  loading: boolean;
  error: Error | null;
  /** Re-run the query against IndexedDB. */
  refetch: () => Promise<void>;
}

export interface UseQueryOptions extends QueryOptions {
  /** When false, skip fetching/subscribing. Default true. */
  enabled?: boolean;
}

export function useQuery<S extends CollectionSchema, C extends keyof S & string>(
  db: DatabaseClient<S> | null | undefined,
  collection: C,
  options?: UseQueryOptions,
): UseQueryResult<InferDoc<S, C>>;
export function useQuery<S extends CollectionSchema, C extends keyof S & string>(
  collection: C,
  options?: UseQueryOptions,
): UseQueryResult<InferDoc<S, C>>;
/**
 * Live query: `db.query` + refresh on collection `subscribe` events.
 *
 * Supports IndexedDB `index` / `range` / `limit` plus client-side `filter` /
 * `orderBy` (see `QueryOptions`). Alias: {@link useLiveQuery}.
 *
 * @example
 * ```tsx
 * const { data, loading } = useQuery(db, 'todos', { index: 'byStatus' });
 * // with DatabaseProvider:
 * const { data } = useQuery('todos', {
 *   filter: (d) => d.status === 'open',
 *   orderBy: { field: 'title', direction: 'asc' },
 *   limit: 20,
 * });
 * ```
 */
export function useQuery<S extends CollectionSchema, C extends keyof S & string>(
  dbOrCollection: DatabaseClient<S> | null | undefined | C,
  collectionOrOptions?: C | UseQueryOptions,
  maybeOptions?: UseQueryOptions,
): UseQueryResult<InferDoc<S, C>> {
  const ctx = useDatabaseContext();

  const explicitDb =
    typeof dbOrCollection === 'string' ? undefined : (dbOrCollection as DatabaseClient<S> | null | undefined);
  const collection = (
    typeof dbOrCollection === 'string' ? dbOrCollection : collectionOrOptions
  ) as C;
  const options: UseQueryOptions =
    typeof dbOrCollection === 'string'
      ? ((collectionOrOptions as UseQueryOptions | undefined) ?? {})
      : (maybeOptions ?? {});

  const db = resolveDatabase(explicitDb, ctx);
  const enabled = options.enabled !== false;

  const { index, range, limit, includeDeleted, filter, orderBy } = options;
  const clientSide = Boolean(filter || orderBy);
  // Options are usually inline objects, so compare them by value.
  const queryKey = JSON.stringify(
    { index, range, limit: clientSide ? undefined : limit, includeDeleted },
    (_key, value: unknown) =>
      typeof value === 'number' && !Number.isFinite(value)
        ? `number:${value}`
        : value,
  );

  const [rows, setRows] = useState<InferDoc<S, C>[]>([]);
  const [loading, setLoading] = useState(Boolean(enabled && db));
  const [error, setError] = useState<Error | null>(null);
  const queryRef = useRef<QueryOptions>({});
  queryRef.current = {
    index,
    range,
    limit: clientSide ? undefined : limit,
    includeDeleted,
  };
  const latestRequest = useRef(0);

  const refetch = useCallback(async () => {
    const request = ++latestRequest.current;
    if (!db || !enabled) {
      setRows([]);
      setLoading(false);
      return;
    }
    try {
      const next = await db.query(collection, queryRef.current);
      if (request !== latestRequest.current) return;
      setRows(next as InferDoc<S, C>[]);
      setError(null);
    } catch (err) {
      if (request !== latestRequest.current) return;
      setError(err instanceof Error ? err : new Error(String(err)));
    }
    setLoading(false);
  }, [db, collection, enabled]);

  useEffect(() => {
    if (!db || !enabled) return;
    return db.subscribe(collection, () => {
      void refetch();
    });
  }, [db, collection, enabled, refetch]);

  useEffect(() => {
    if (db && enabled) setLoading(true);
    void refetch();
    return () => {
      latestRequest.current++; // ignore answers to the previous query
    };
  }, [db, enabled, refetch, queryKey]);

  // `filter` is typically a new function each render: apply it here instead of
  // querying again, and keep the array identity when the result is the same.
  const result = clientSide
    ? applyClientQueryOptions(rows, { filter, orderBy, limit })
    : rows;
  const previous = useRef(result);
  if (!sameItems(previous.current, result)) previous.current = result;

  return { data: previous.current, loading, error, refetch };
}

function sameItems<T>(a: T[], b: T[]): boolean {
  return a === b || (a.length === b.length && a.every((x, i) => x === b[i]));
}

/**
 * Alias for {@link useQuery} — Dexie-style naming for live reactive queries.
 */
export const useLiveQuery = useQuery;
