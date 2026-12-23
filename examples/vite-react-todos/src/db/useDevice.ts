import { useEffect, useMemo, useState } from 'react';
import { createDatabase, type DatabaseClient } from 'worker-sync-db';
import { useQuery, useSyncStatus } from 'worker-sync-db/react';
import { connectTo, type DeviceName } from '../sync/demoServer.js';
import { mergeTasks } from './mergeTasks.js';
import { newTask, schema, type Task, type TaskInput } from './schema.js';
import { dedicatedWorkerUrl, sharedWorkerUrl } from './workers.js';

/** One simulated device: its own database, worker and queue. */
export function useDevice(name: DeviceName) {
  const [db, setDb] = useState<DatabaseClient<typeof schema> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unsent, setUnsent] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let closed = false;
    let client: DatabaseClient<typeof schema> | undefined;
    createDatabase({
      schema,
      dbName: `wsd-demo-${name}`,
      sharedWorker: sharedWorkerUrl,
      dedicatedWorker: dedicatedWorkerUrl,
      remote: connectTo(name),
      resolveConflict: mergeTasks,
    }).then(
      (opened) => {
        if (closed) return opened.close();
        client = opened;
        setDb(opened);
        void opened.syncNow();
      },
      (err: unknown) => {
        if (!closed) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      closed = true;
      client?.close();
    };
  }, [name]);

  const { data } = useQuery(db, 'tasks');
  const status = useSyncStatus(db);

  // The queue is what makes offline edits safe, so the demo shows it.
  useEffect(() => {
    if (!db) return;
    let current = true;
    db.getPendingOps().then(
      (ops) => {
        if (current) setUnsent(new Set(ops.map((op) => op.doc.id)));
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [db, data, status]);

  const tasks = useMemo(
    () => [...data].sort((a, b) => a.createdAt - b.createdAt),
    [data],
  );

  const actions = useMemo(() => {
    if (!db) return null;
    const save = (task: TaskInput) => db.put('tasks', task);
    return {
      add: (title: string) => save(newTask(title)),
      rename: (task: Task, title: string) =>
        save({ ...task, title, titleAt: Date.now() }),
      toggle: (task: Task) =>
        save({ ...task, done: !task.done, doneAt: Date.now() }),
      remove: (task: Task) => db.delete('tasks', task.id),
      get: (id: string) => db.get('tasks', id),
      /** A paused sync behaves like a lost connection: edits wait in the queue. */
      setOnline: (online: boolean) => (online ? db.resumeSync() : db.pauseSync()),
      async clear() {
        await db.clear('tasks');
        await db.resumeSync();
        await db.syncNow();
      },
    };
  }, [db]);

  return {
    name,
    error,
    actions,
    tasks,
    unsent,
    online: status?.paused !== true,
  };
}

export type Device = ReturnType<typeof useDevice>;
