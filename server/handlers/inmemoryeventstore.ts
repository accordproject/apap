// Migrated to @modelcontextprotocol/server@2.0.0 (SDK 2.0 line).
// The old private `@modelcontextprotocol/sdk/dist/esm/*` paths no longer exist
// in the split-package layout; both `EventStore` and `JSONRPCMessage` are now
// public exports of `@modelcontextprotocol/server`.
import type { EventStore, JSONRPCMessage } from "@modelcontextprotocol/server";

export const DEFAULT_MAX_EVENTS = 1000;
export const DEFAULT_EVENT_TTL_MS = 30 * 60 * 1000; // 30 minutes, matching MCP session idle timeout

export interface InMemoryEventStoreOptions {
  /** Maximum number of events retained across streams before oldest entries are evicted. */
  maxEvents?: number;
  /** Time-to-live for stored events in milliseconds. */
  ttlMs?: number;
  /** Clock function used for timestamps and TTL checks (defaults to `Date.now`). */
  now?: () => number;
}

interface StoredEvent {
  streamId: string;
  message: JSONRPCMessage;
  createdAt: number;
  sequence: number;
}

/**
 * Bounded in-memory implementation of the MCP `EventStore` interface for
 * Streamable HTTP resumability. Retains events in insertion order up to
 * `maxEvents` and `ttlMs`, and resolves stream IDs from stored metadata so
 * streams with underscores (such as `_GET_stream`) resume reliably.
 */
export class InMemoryEventStore implements EventStore {
  private events: Map<string, StoredEvent> = new Map();
  private readonly maxEvents: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private nextSequence = 0;

  constructor(options: InMemoryEventStoreOptions = {}) {
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    const ttlMs = options.ttlMs ?? DEFAULT_EVENT_TTL_MS;

    if (!Number.isSafeInteger(maxEvents) || maxEvents <= 0) {
      throw new Error('InMemoryEventStore maxEvents must be a positive safe integer.');
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      throw new Error('InMemoryEventStore ttlMs must be a positive safe integer.');
    }

    this.maxEvents = maxEvents;
    this.ttlMs = ttlMs;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Generates a unique event ID for a given stream ID.
   */
  private generateEventId(streamId: string, timestamp: number, sequence: number): string {
    return `${streamId}_${timestamp}_${sequence}_${Math.random().toString(36).substring(2, 10)}`;
  }

  /**
   * Evicts all stored events whose age exceeds `ttlMs`.
   */
  private pruneExpired(currentTime: number): void {
    for (const [eventId, entry] of this.events.entries()) {
      if (currentTime - entry.createdAt > this.ttlMs) {
        this.events.delete(eventId);
      }
    }
  }

  /**
   * Stores an event with a generated event ID, pruning expired entries and
   * evicting the oldest entries if `maxEvents` has been reached.
   * Implements `EventStore.storeEvent`.
   */
  async storeEvent(streamId: string, message: JSONRPCMessage): Promise<string> {
    const currentTime = this.now();
    this.pruneExpired(currentTime);

    while (this.events.size >= this.maxEvents) {
      const oldestKey = this.events.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.events.delete(oldestKey);
    }

    const sequence = this.nextSequence++;
    const eventId = this.generateEventId(streamId, currentTime, sequence);
    this.events.set(eventId, { streamId, message, createdAt: currentTime, sequence });
    return eventId;
  }

  /**
   * Looks up the stream ID associated with a stored, non-expired event ID.
   * Implements `EventStore.getStreamIdForEventId`.
   */
  async getStreamIdForEventId(eventId: string): Promise<string | undefined> {
    if (!eventId) {
      return undefined;
    }
    this.pruneExpired(this.now());
    return this.events.get(eventId)?.streamId;
  }

  /**
   * Replays events that occurred after a specific event ID in insertion order.
   * Implements `EventStore.replayEventsAfter`.
   */
  async replayEventsAfter(lastEventId: string,
    { send }: { send: (eventId: string, message: JSONRPCMessage) => Promise<void> }
  ): Promise<string> {
    this.pruneExpired(this.now());

    if (!lastEventId) {
      return '';
    }

    const anchor = this.events.get(lastEventId);
    if (!anchor || !anchor.streamId) {
      return '';
    }

    const streamId = anchor.streamId;
    let firstSequence = anchor.sequence + 1;
    while (firstSequence < this.nextSequence) {
      // Snapshot before yielding to send: concurrent writes can evict even the
      // next entry in a live Map iterator.
      const batch: Array<[string, JSONRPCMessage]> = [];
      for (const [eventId, event] of this.events) {
        if (event.streamId === streamId && event.sequence >= firstSequence) {
          batch.push([eventId, event.message]);
        }
      }

      // The SDK attaches the live stream after replay returns. Catch up with
      // retained arrivals without relying on the anchor still being present.
      firstSequence = this.nextSequence;
      for (const [eventId, message] of batch) {
        await send(eventId, message);
      }
    }
    return streamId;
  }
}
