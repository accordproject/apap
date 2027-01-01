import { AuthenticatedPrincipal, DevelopmentPrincipal } from '../auth/types';
import { prepareTriggerReceipt } from './triggerReceipts';

const principal = new AuthenticatedPrincipal('buyer', 'purchasing', [], [], {});
const prepare = (request: unknown, key = 'delivery-42') => prepareTriggerReceipt(principal, 42, key, request);

describe('prepareTriggerReceipt', () => {
    it('scopes the operation to the agreement and authenticated organization and subject', () => {
        const { identity } = prepare({ delta: 1 });
        expect(identity).toMatchObject({
            agreementId: 42,
            ownerKey: '["purchasing","buyer"]',
            operationKey: 'delivery-42',
            requestFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        const other = new AuthenticatedPrincipal('purchasing:buyer', undefined, [], [], {});
        expect(prepareTriggerReceipt(other, 42, 'delivery-42', {}).identity.ownerKey)
            .toBe('[null,"purchasing:buyer"]');
    });

    it('ignores nested object order and keeps a private snapshot', () => {
        const request = { z: [{ amount: 3, currency: 'EUR' }], a: 1 };
        const first = prepare(request);
        expect(first.identity.requestFingerprint).toBe(
            prepare({ a: 1, z: [{ currency: 'EUR', amount: 3 }] }).identity.requestFingerprint,
        );
        request.z[0].amount = 9;
        expect(first.snapshot).toEqual({ a: 1, z: [{ amount: 3, currency: 'EUR' }] });
    });

    it.each([
        [{ items: [1, 2] }, { items: [2, 1] }],
        [{}, { amount: 1 }],
        [{}, { amount: null }],
        [{ amount: -0 }, { amount: 0 }],
    ])('distinguishes %j and %j', (first, retry) => {
        expect(prepare(first).identity.requestFingerprint).not.toBe(prepare(retry).identity.requestFingerprint);
    });

    it('preserves signed zero when decoding the snapshot', () => {
        expect(prepare({ amount: -0 }).snapshot).toEqual({ amount: -0 });
    });

    it.each(['', 'has a space', 'has\na\nnewline', 'résumé', 'x'.repeat(129)])('rejects invalid key %j', (key) => {
        expect(() => prepare({}, key)).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }));
    });

    it('accepts the largest valid key', () => {
        const key = 'A.0_~-'.padEnd(128, 'x');
        expect(prepare({}, key).identity.operationKey).toBe(key);
    });

    it('rejects a missing or unauthenticated identity', () => {
        const noSubject = new AuthenticatedPrincipal('', 'purchasing', [], [], {});
        for (const caller of [new DevelopmentPrincipal(), noSubject]) {
            expect(() => prepareTriggerReceipt(caller, 42, 'delivery-42', {}))
                .toThrow(expect.objectContaining({ code: 'TRIGGER_OPERATION_IDENTITY_REQUIRED' }));
        }
    });

    it('bounds the UTF-8 size of the serialized identity', () => {
        const subject = 'é'.repeat(507) + 'x';
        const caller = new AuthenticatedPrincipal(subject, undefined, [], [], {});
        expect(Buffer.byteLength(prepareTriggerReceipt(caller, 42, 'delivery-42', {}).identity.ownerKey)).toBe(1024);
        const oversized = new AuthenticatedPrincipal(subject + 'x', undefined, [], [], {});
        expect(() => prepareTriggerReceipt(oversized, 42, 'delivery-42', {}))
            .toThrow(expect.objectContaining({ code: 'TRIGGER_OPERATION_IDENTITY_REQUIRED' }));
    });

    it.each([NaN, Infinity, undefined, new Date(0), { items: [undefined as unknown] }])(
        'rejects non-JSON value %j',
        (input) => {
            expect(() => prepare(input)).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }));
        },
    );

    it('limits nesting and rejects cycles', () => {
        let nested: unknown = 'leaf';
        for (let i = 0; i < 100; i++) nested = { nested };
        expect(prepare(nested).snapshot).toEqual(nested);
        expect(() => prepare({ nested })).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }));

        const cycle: { self?: unknown } = {};
        cycle.self = cycle;
        expect(() => prepare(cycle)).toThrow(expect.objectContaining({ code: 'INVALID_PAYLOAD' }));
    });
});
