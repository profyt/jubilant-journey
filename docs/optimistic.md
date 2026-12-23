# Optimistic UI helpers

Every `put` is already local and instant. These helpers are for apps that send the write to their server themselves, without `remote`.

## Temp ids

```typescript
import { createTempId, isTempId } from 'worker-sync-db';

const id = createTempId(); // tmp_<uuid>
if (isTempId(id)) {
  // still a client placeholder — replace after your API assigns a stable id if needed
}
```

Use a temp id in `put` so the UI can render immediately. If your backend returns a different id, `put` the server doc and `delete` the temp row (or keep the temp id if your API accepts client ids).

## `withOptimisticPut`

Local `put` → your async work → on failure, best-effort rollback: an update restores the previous document, a create is soft-deleted. If the row was edited again meanwhile, it is left alone.

```typescript
import { createTempId, withOptimisticPut } from 'worker-sync-db';

await withOptimisticPut(
  db,
  'todos',
  { id: createTempId(), title: 'Milk', status: 'open' },
  async (saved) => {
    const res = await fetch('/api/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(saved),
    });
    if (!res.ok) throw new Error('create failed');
  },
);
```

### Limits

- Rollback is another local write; if sync is configured, both the put and the rollback may enqueue — prefer calling this **before** enabling remote sync for that flow, or accept LWW queue ops.
- Does not wrap `syncNow` / push failures automatically; bind to your own network call.
- Not a general transaction across UI + remote — for multi-collection atomic local writes see `batch()`.
