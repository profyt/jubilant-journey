const BASE_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
/** Reconnect when a connection delivers nothing, not even a heartbeat. */
const IDLE_TIMEOUT_MS = 90_000;

export interface RemoteEventsOptions {
  url: string;
  /** Shared by all tabs of one database, so that only one holds a connection. */
  lockName: string;
  getHeaders: (unauthorized: boolean) => Promise<Record<string, string>>;
  /** Called on connect (changes may have been missed) and on every event. */
  onChange: () => void;
}

/**
 * Server-sent events over `fetch`, because `EventSource` cannot send an
 * Authorization header. Event contents are ignored: any event means "pull".
 */
export class RemoteEvents {
  private readonly controller = new AbortController();

  constructor(private readonly options: RemoteEventsOptions) {
    void this.run().catch(() => undefined);
  }

  stop(): void {
    this.controller.abort();
  }

  private async run(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.locks) {
      return this.keepConnected();
    }
    await navigator.locks.request(
      this.options.lockName,
      { signal: this.controller.signal },
      () => this.keepConnected(),
    );
  }

  private async keepConnected(): Promise<void> {
    const { signal } = this.controller;
    let failures = 0;
    let unauthorized = false;
    while (!signal.aborted) {
      try {
        const status = await this.listen(unauthorized, () => {
          failures = 0;
        });
        const tokenRejected = status === 401 && !unauthorized;
        unauthorized = status === 401;
        if (tokenRejected) continue; // ask for a fresh token right away
        if (status !== 200) failures++;
      } catch {
        failures++;
      }
      const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** failures);
      await sleep(delay * (0.8 + Math.random() * 0.4), signal);
    }
  }

  private async listen(
    unauthorized: boolean,
    onConnected: () => void,
  ): Promise<number> {
    const { url, getHeaders, onChange } = this.options;
    const connection = new AbortController();
    const abort = () => connection.abort();
    this.controller.signal.addEventListener('abort', abort, { once: true });
    let idle = setTimeout(abort, IDLE_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: {
          ...(await getHeaders(unauthorized)),
          Accept: 'text/event-stream',
        },
        cache: 'no-store',
        signal: connection.signal,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return response.status;
      }
      onConnected();
      onChange();

      const reader = response.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      let line = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return 200;
        clearTimeout(idle);
        idle = setTimeout(abort, IDLE_TIMEOUT_MS);
        const lines = (line + value).split(/\r\n|\r|\n/);
        line = lines.pop() ?? '';
        if (lines.some((l) => l.startsWith('data'))) onChange();
      }
    } finally {
      clearTimeout(idle);
      connection.abort();
      this.controller.signal.removeEventListener('abort', abort);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
