import type { SyncConfig } from '../shared/protocol.js';
import type { CollectionSchema } from '../shared/schema.js';
import type { RemoteSyncAdapter, SyncOptions } from '../sync/RemoteSyncAdapter.js';
import {
  PortBridge,
  type OnConflictHandler,
  type PortBridgeOptions,
} from './PortBridge.js';
import { resolveWorkerScriptUrl } from './resolveWorkerScriptUrl.js';

export interface DedicatedWorkerBridgeOptions {
  dbName: string;
  schema: CollectionSchema;
  dedicatedWorkerUrl: string | URL;
  remote?: RemoteSyncAdapter;
  getHeaders?: PortBridgeOptions['getHeaders'];
  resolveConflict?: PortBridgeOptions['resolveConflict'];
  syncOptions?: SyncOptions;
  sync?: SyncConfig;
  onConflict?: OnConflictHandler;
}

export async function connectDedicatedWorker(
  options: DedicatedWorkerBridgeOptions,
): Promise<PortBridge> {
  const url = resolveWorkerScriptUrl(options.dedicatedWorkerUrl);

  const worker = new Worker(url, { type: 'module' });

  const port = await new Promise<MessagePort>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Dedicated worker port handshake timeout'));
    }, 10_000);

    worker.addEventListener('message', function onMessage(event: MessageEvent) {
      if (event.data?.type === 'port' && event.ports[0]) {
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        resolve(event.ports[0]);
      }
    });

    worker.addEventListener('error', (e) => {
      clearTimeout(timer);
      reject(e.error ?? new Error('Dedicated worker failed'));
    });
  });

  const bridge = new PortBridge(port, {
    remote: options.remote,
    getHeaders: options.getHeaders,
    resolveConflict: options.resolveConflict,
    onConflict: options.onConflict,
  });

  worker.addEventListener('error', () => {
    bridge.close();
  });

  const syncConfig: SyncConfig | undefined =
    options.sync ??
    (options.remote ? { kind: 'delegate' } : undefined);

  await bridge.connect({
    type: 'connect',
    dbName: options.dbName,
    schema: options.schema,
    syncCapable: Boolean(
        options.remote ?? options.getHeaders ?? options.resolveConflict,
      ),
      resolvesConflicts: Boolean(options.resolveConflict),
      syncOptions: options.syncOptions,
    sync: syncConfig,
  });

  return bridge;
}
