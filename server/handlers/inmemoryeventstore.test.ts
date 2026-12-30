import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import {
    DEFAULT_EVENT_TTL_MS,
    DEFAULT_MAX_EVENTS,
    InMemoryEventStore,
} from './inmemoryeventstore';

function makeNotification(method: string): JSONRPCMessage {
    return {
        jsonrpc: '2.0',
        method,
        params: {},
    };
}

describe('InMemoryEventStore', () => {
    it('exports sensible default retention limits', () => {
        expect(DEFAULT_MAX_EVENTS).toBe(1000);
        expect(DEFAULT_EVENT_TTL_MS).toBe(30 * 60 * 1000);
    });

    it('rejects non-positive or non-integer maxEvents and ttlMs', () => {
        expect(() => new InMemoryEventStore({ maxEvents: 0 })).toThrow();
        expect(() => new InMemoryEventStore({ maxEvents: -5 })).toThrow();
        expect(() => new InMemoryEventStore({ maxEvents: 1.5 })).toThrow();
        expect(() => new InMemoryEventStore({ ttlMs: 0 })).toThrow();
        expect(() => new InMemoryEventStore({ ttlMs: -100 })).toThrow();
        expect(() => new InMemoryEventStore({ ttlMs: 2.5 })).toThrow();
    });

    it('resumes standalone _GET_stream and other underscore-containing stream IDs', async () => {
        const store = new InMemoryEventStore();

        const e1 = await store.storeEvent('_GET_stream', makeNotification('notifications/one'));
        const e2 = await store.storeEvent('_GET_stream', makeNotification('notifications/two'));
        const e3 = await store.storeEvent('stream_with_underscores', makeNotification('notifications/other'));

        await expect(store.getStreamIdForEventId(e1)).resolves.toBe('_GET_stream');
        await expect(store.getStreamIdForEventId(e3)).resolves.toBe('stream_with_underscores');
        await expect(store.getStreamIdForEventId('')).resolves.toBeUndefined();
        await expect(store.getStreamIdForEventId('missing-id')).resolves.toBeUndefined();

        const replayed: Array<{ eventId: string; message: JSONRPCMessage }> = [];
        const streamId = await store.replayEventsAfter(e1, {
            send: async (eventId, message) => {
                replayed.push({ eventId, message });
            },
        });

        expect(streamId).toBe('_GET_stream');
        expect(replayed).toEqual([
            { eventId: e2, message: makeNotification('notifications/two') },
        ]);
    });

    it('preserves insertion order when multiple events are stored in the same millisecond', async () => {
        const fixedNow = 1_700_000_000_000;
        const store = new InMemoryEventStore({ now: () => fixedNow });

        const ids: string[] = [];
        for (let i = 0; i < 10; i++) {
            ids.push(await store.storeEvent('stream-1', makeNotification(`notifications/${i}`)));
        }

        // All event IDs are distinct even with an identical timestamp
        expect(new Set(ids).size).toBe(10);

        const replayedMethods: string[] = [];
        const streamId = await store.replayEventsAfter(ids[0], {
            send: async (_eventId, message) => {
                replayedMethods.push((message as { method: string }).method);
            },
        });

        expect(streamId).toBe('stream-1');
        expect(replayedMethods).toEqual(
            Array.from({ length: 9 }, (_, i) => `notifications/${i + 1}`),
        );
    });

    it('isolates replayed events to the target stream', async () => {
        const store = new InMemoryEventStore();

        const s1a = await store.storeEvent('stream-a', makeNotification('a/1'));
        await store.storeEvent('stream-b', makeNotification('b/1'));
        const s1b = await store.storeEvent('stream-a', makeNotification('a/2'));

        const replayed: string[] = [];
        const streamId = await store.replayEventsAfter(s1a, {
            send: async (_eventId, message) => {
                replayed.push((message as { method: string }).method);
            },
        });

        expect(streamId).toBe('stream-a');
        expect(replayed).toEqual(['a/2']);
        expect(s1b).toBeDefined();
    });

    it('finishes replay in order when another stream evicts the entire batch during send', async () => {
        const store = new InMemoryEventStore({ maxEvents: 3 });
        const anchor = await store.storeEvent('A', makeNotification('a/1'));
        const second = await store.storeEvent('A', makeNotification('a/2'));
        const third = await store.storeEvent('A', makeNotification('a/3'));

        const send = jest.fn(async (id: string, _message: JSONRPCMessage) => {
            if (id === second) {
                for (const method of ['b/1', 'b/2', 'b/3']) {
                    await store.storeEvent('B', makeNotification(method));
                }
            }
        });

        await expect(store.replayEventsAfter(anchor, { send })).resolves.toBe('A');
        expect(send.mock.calls).toEqual([
            [second, makeNotification('a/2')],
            [third, makeNotification('a/3')],
        ]);
        await expect(store.getStreamIdForEventId(third)).resolves.toBeUndefined();
        await expect(store.replayEventsAfter(anchor, { send })).resolves.toBe('');
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('delivers same-stream arrivals once before handing off to live delivery', async () => {
        const store = new InMemoryEventStore({ maxEvents: 3, now: () => 1000 });
        const anchor = await store.storeEvent('A', makeNotification('a/1'));
        const second = await store.storeEvent('A', makeNotification('a/2'));
        const third = await store.storeEvent('A', makeNotification('a/3'));
        const seen: string[] = [];
        let fourth: string;

        await store.replayEventsAfter(anchor, {
            send: async id => {
                seen.push(id);
                if (id === second) {
                    await store.storeEvent('B', makeNotification('b/1'));
                    fourth = await store.storeEvent('A', makeNotification('a/4'));
                }
            },
        });

        expect(seen).toEqual([second, third, fourth]);
    });

    it('evicts oldest events once maxEvents is reached', async () => {
        let clock = 1000;
        const store = new InMemoryEventStore({ maxEvents: 3, now: () => clock++ });

        const e1 = await store.storeEvent('stream-1', makeNotification('m/1'));
        const e2 = await store.storeEvent('stream-1', makeNotification('m/2'));
        const e3 = await store.storeEvent('stream-1', makeNotification('m/3'));
        const e4 = await store.storeEvent('stream-1', makeNotification('m/4'));

        // e1 was evicted; e2, e3, e4 remain
        await expect(store.getStreamIdForEventId(e1)).resolves.toBeUndefined();
        await expect(store.getStreamIdForEventId(e2)).resolves.toBe('stream-1');

        const sendEvicted = jest.fn(async () => {});
        await expect(store.replayEventsAfter(e1, { send: sendEvicted })).resolves.toBe('');
        expect(sendEvicted).not.toHaveBeenCalled();

        const replayed: string[] = [];
        await expect(store.replayEventsAfter(e2, {
            send: async (_eventId, message) => {
                replayed.push((message as { method: string }).method);
            },
        })).resolves.toBe('stream-1');
        expect(replayed).toEqual(['m/3', 'm/4']);
        expect(e3).toBeDefined();
        expect(e4).toBeDefined();
    });

    it('expires events older than ttlMs on lookup, replay, and store', async () => {
        let clock = 10_000;
        const store = new InMemoryEventStore({ ttlMs: 5_000, now: () => clock });

        const old1 = await store.storeEvent('stream-1', makeNotification('old/1'));
        const old2 = await store.storeEvent('stream-1', makeNotification('old/2'));

        // Advance clock by 4s; add a fresh event
        clock += 4_000;
        const fresh = await store.storeEvent('stream-1', makeNotification('fresh/1'));

        // Advance clock by 2s (old1/old2 are 6s old > 5s TTL; fresh is 2s old <= 5s TTL)
        clock += 2_000;

        await expect(store.getStreamIdForEventId(old1)).resolves.toBeUndefined();
        await expect(store.getStreamIdForEventId(old2)).resolves.toBeUndefined();
        await expect(store.getStreamIdForEventId(fresh)).resolves.toBe('stream-1');

        const sendExpired = jest.fn(async () => {});
        await expect(store.replayEventsAfter(old1, { send: sendExpired })).resolves.toBe('');
        expect(sendExpired).not.toHaveBeenCalled();

        const replayed: string[] = [];
        await expect(store.replayEventsAfter(fresh, {
            send: async (_eventId, message) => {
                replayed.push((message as { method: string }).method);
            },
        })).resolves.toBe('stream-1');
        expect(replayed).toEqual([]);
    });

    it('returns empty string for empty or unknown lastEventId', async () => {
        const store = new InMemoryEventStore();
        const send = jest.fn(async () => {});

        await expect(store.replayEventsAfter('', { send })).resolves.toBe('');
        await expect(store.replayEventsAfter('does-not-exist', { send })).resolves.toBe('');
        expect(send).not.toHaveBeenCalled();
    });
});
