import type { Database } from './db.js';

const HEARTBEAT_MS = 25_000;

/** Tells a user's open event streams that there is something to pull. */
export class ChangeEvents {
  private readonly streams = new Map<string, Set<() => void>>();

  static async start(db: Database): Promise<ChangeEvents> {
    const events = new ChangeEvents();
    await db.listen(
      (userId) => events.streams.get(userId)?.forEach((send) => send()),
      () => events.streams.forEach((sends) => sends.forEach((send) => send())),
    );
    return events;
  }

  /** Number of open streams. */
  get size(): number {
    let size = 0;
    for (const sends of this.streams.values()) size += sends.size;
    return size;
  }

  stream(userId: string, heartbeatMs = HEARTBEAT_MS): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let stop = () => {};
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => controller.enqueue(encoder.encode(text));
        const send = () => write('data: {"type":"change"}\n\n');
        const heartbeat = setInterval(() => write(': heartbeat\n\n'), heartbeatMs);
        const sends = this.streams.get(userId) ?? new Set<() => void>();
        this.streams.set(userId, sends.add(send));
        stop = () => {
          clearInterval(heartbeat);
          sends.delete(send);
          if (sends.size === 0 && this.streams.get(userId) === sends) {
            this.streams.delete(userId);
          }
        };
        // Sent once the stream is registered: a client that pulls after this
        // line cannot miss a change.
        write(': connected\n\n');
      },
      cancel: () => stop(),
    });
  }
}
