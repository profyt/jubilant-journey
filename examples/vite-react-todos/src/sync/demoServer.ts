/**
 * A stand-in for your backend. It follows the same rules as a real one (see
 * examples/sync-server) but lives in localStorage, so that it survives a reload
 * and every open tab talks to the same server.
 */
import type { PendingOp, RemoteChange, RemoteSyncAdapter } from 'worker-sync-db';
import type { TaskInput } from '../db/schema.js';

export type DeviceName = 'phone' | 'laptop';

export type LogEntry = {
  id: number;
  device: DeviceName;
  /** `push`: device to server. `pull`: server to device. */
  kind: 'push' | 'pull';
  count: number;
  at: number;
};

type StoredChange = {
  revision: number;
  change: RemoteChange;
  /** Who sent it; a device gets its own changes back, which is not news. */
  from?: DeviceName;
};

export type ServerState = {
  /** Cursors of another server are not valid here. */
  serverId: string;
  revision: number;
  changes: Record<string, StoredChange>;
  appliedOps: string[];
  log: LogEntry[];
};

const STORAGE_KEY = 'wsd-demo-server';
const LATENCY_MS = 350;
const LOG_LENGTH = 6;
const REMEMBERED_OPS = 500;

const channel = new BroadcastChannel(STORAGE_KEY);
const listeners = new Set<() => void>();
let cachedText: string | null = null;
let cached: ServerState | null = null;

function announce(): void {
  listeners.forEach((listener) => listener());
}
channel.onmessage = announce;

function emptyServer(): ServerState {
  return {
    serverId: crypto.randomUUID(),
    revision: 0,
    changes: {},
    appliedOps: [],
    log: [],
  };
}

/** Returns the same object until the stored state changes. */
export function readServer(): ServerState {
  const text = localStorage.getItem(STORAGE_KEY);
  if (cached === null || text !== cachedText) {
    cachedText = text;
    cached = text === null ? emptyServer() : (JSON.parse(text) as ServerState);
  }
  return cached;
}

/** localStorage calls are synchronous, so nothing runs between read and write. */
function updateServer(update: (state: ServerState) => void): void {
  const state = structuredClone(readServer());
  update(state);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  channel.postMessage(null);
  announce();
}

export function subscribeToServer(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function store(state: ServerState, change: RemoteChange, from?: DeviceName): void {
  state.revision += 1;
  state.changes[change.doc.id] = { revision: state.revision, change, from };
}

function addToLog(state: ServerState, entry: Omit<LogEntry, 'id' | 'at'>): void {
  const id = (state.log[0]?.id ?? 0) + 1;
  state.log = [{ ...entry, id, at: Date.now() }, ...state.log].slice(0, LOG_LENGTH);
}

/** Tasks that are on the server before any device connects. */
export function seedServer(tasks: TaskInput[], onlyIfNew = false): void {
  if (onlyIfNew && localStorage.getItem(STORAGE_KEY) !== null) return;
  updateServer((state) => {
    for (const task of tasks) {
      store(state, {
        collection: 'tasks',
        kind: 'put',
        doc: { ...task, _version: 1, _updatedAt: task.createdAt },
      });
    }
  });
}

const latency = () => new Promise((resolve) => setTimeout(resolve, LATENCY_MS));

function isOlder(op: PendingOp, stored: StoredChange | undefined): boolean {
  if (!stored) return false;
  const a = op.doc;
  const b = stored.change.doc;
  return (a._updatedAt - b._updatedAt || a._version - b._version) < 0;
}

/** What an app would normally do with `fetch` to its push and pull endpoints. */
export function connectTo(device: DeviceName): RemoteSyncAdapter {
  return {
    async push(ops) {
      await latency();
      const applied: string[] = [];
      const conflicts: Array<{ opId: string; reason: string }> = [];
      updateServer((state) => {
        for (const op of ops) {
          if (!state.appliedOps.includes(op.opId)) {
            if (isOlder(op, state.changes[op.doc.id])) {
              conflicts.push({ opId: op.opId, reason: 'stale' });
              continue;
            }
            store(
              state,
              { collection: op.collection, kind: op.kind, doc: op.doc },
              device,
            );
            state.appliedOps = [op.opId, ...state.appliedOps].slice(0, REMEMBERED_OPS);
          }
          applied.push(op.opId);
        }
        if (applied.length > 0) {
          addToLog(state, { device, kind: 'push', count: applied.length });
        }
      });
      return { applied, conflicts };
    },

    async pull(cursor) {
      await latency();
      const { serverId, revision, changes } = readServer();
      const [knownServer, knownRevision] = (cursor ?? '').split('/');
      const since = knownServer === serverId ? Number(knownRevision) : 0;
      const news = Object.values(changes)
        .filter((stored) => stored.revision > since)
        .sort((a, b) => a.revision - b.revision);
      const count = news.filter((stored) => stored.from !== device).length;
      if (count > 0) {
        updateServer((state) => addToLog(state, { device, kind: 'pull', count }));
      }
      return {
        changes: news.map((stored) => stored.change),
        nextCursor: `${serverId}/${revision}`,
        hasMore: false,
      };
    },

    subscribe(onChange) {
      let seen = readServer().revision;
      return subscribeToServer(() => {
        const { revision } = readServer();
        if (revision === seen) return;
        seen = revision;
        onChange();
      });
    },
  };
}
