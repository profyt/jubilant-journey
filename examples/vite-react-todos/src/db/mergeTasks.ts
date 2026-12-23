import type { ResolveConflict } from 'worker-sync-db';

/** Two devices changed one task: keep the later edit of each field. */
export const mergeTasks: ResolveConflict = ({ local, remote }) => {
  if (remote._deleted) return 'remote';
  if (local._deleted) return 'local';
  const merged = { ...remote };
  for (const field of ['title', 'done']) {
    const editedAt = `${field}At`;
    if (Number(local[editedAt]) > Number(remote[editedAt])) {
      merged[field] = local[field];
      merged[editedAt] = local[editedAt];
    }
  }
  return merged;
};
