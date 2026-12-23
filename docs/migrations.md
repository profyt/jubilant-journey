# Schema migrations & semver checklist

On `connect`, worker-sync-db compares the stored collections and indexes with your schema. If any are missing, it raises the IndexedDB version by one and adds them. Compatible changes upgrade automatically; incompatible ones throw `SchemaMismatch`.

Conflicts remain **last-write-wins** on `_updatedAt` / `_version` — not CRDT.

## Compatible vs breaking

| Change | Kind | What happens |
|--------|------|----------------|
| Add a collection | Compatible | New object store created on upgrade |
| Add an index | Compatible | Index created on existing store |
| Remove a collection | Compatible | Stored data is kept but no longer used (upgrades only add, so an older open tab cannot drop newer collections) |
| Change `keyPath` | **Breaking** | `SchemaMismatch` — use new `dbName` or wipe |
| Change an index’s key path | **Breaking** | `SchemaMismatch` |
| Rename a collection | **Breaking** | Treated as remove + add (data not moved) |

Tooling: `describeSchemaChange(previous, next)` → `{ kind: 'identical' \| 'compatible' \| 'incompatible', detail? }`.

## Shipping checklist

Before releasing an app (or library demo) that changes the schema:

1. **Classify** the change with `describeSchemaChange` in CI or a small script.
2. **Additive only?** Ship with the same `dbName`; tabs do not have to reload at once: old tabs keep working with the old schema and get the new one on reload.
3. **Breaking?** Pick one:
   - New `dbName` (e.g. `my-app-v2`) and optional one-shot data copy in app code, or
   - Document that users must clear site data / IndexedDB.
4. **Semver for apps** depending on this package:
   - Additive schema in *your* app → typically a **minor** app release (clients auto-migrate).
   - Breaking schema / new `dbName` → **major** (or explicit migration notes).
5. **Library consumers of worker-sync-db:** follow [Keep a Changelog](../CHANGELOG.md) — runtime API breaks are majors; additive APIs are minors.
6. **Multi-tab:** use the **same** `dbName` in every tab. Tabs with different compatible schemas can run side by side after a deploy; only a tab with a changed key path fails to connect.
7. **Sync:** pending ops stay in `sync_queue` across reloads; after a breaking `dbName` change the old queue is abandoned with the old DB.
8. **Tests:** cover `describeSchemaChange` + reopen with the new schema (see `tests/schema-migrate.test.ts`).

## Example — additive index

```typescript
import { describeSchemaChange } from 'worker-sync-db';

const previous = {
  todos: { keyPath: 'id', indexes: { byStatus: 'status' } },
};
const next = {
  todos: {
    keyPath: 'id',
    indexes: { byStatus: 'status', byTitle: 'title' },
  },
};

const change = describeSchemaChange(previous, next);
// { kind: 'compatible' }
```

## See also

- [troubleshooting.md](troubleshooting.md) — `SchemaMismatch`
- [api.md](api.md) — `describeSchemaChange` / `computeSchemaVersion`
- [getting-started.md](getting-started.md) — schema basics
