import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import path from 'path';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { Agreement, Template } from '../db/schema';
import { extractTemplateForDatabase } from '../handlers/templatebuilder';
import { triggerAgreement } from './agreementService';
import { InvalidPayloadError } from './errors';
import { createLegacyPolicyContext } from './policy';

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
const REQUEST = 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest';
const GENERIC_REQUEST = 'org.accordproject.runtime@0.2.0.Request';

let templateRow: any;

beforeAll(async () => {
    const apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
    expect(apTemplate.getRequestTypes()).toEqual([GENERIC_REQUEST, REQUEST]);
    templateRow = { id: 1, ...extractTemplateForDatabase(apTemplate as any, 'test://template/latedelivery', apTemplate.getHash()) };
}, 60000);

const agreement = {
    id: 7,
    uri: 'test://agreement/7',
    data: {},
    template: 'resource:org.accordproject.protocol@1.0.0.Template#test%3A%2F%2Ftemplate%2Flatedelivery',
    templateHash: null as string | null,
    state: { count: 3 },
    agreementStatus: 'DRAFT',
};

// Answers the lookups before the trigger transaction. The transaction itself
// throws a marker, so reaching it means validation accepted the request.
const REACHED_TRANSACTION = new Error('reached transaction');
function fakeDb() {
    const writes = jest.fn();
    const transaction = jest.fn(async () => { throw REACHED_TRANSACTION; });
    const db: any = {
        select: () => ({
            from: (table: unknown) => ({
                where: () => ({
                    limit: async () => (table === Agreement ? [agreement] : table === Template ? [templateRow] : []),
                }),
            }),
        }),
        insert: writes,
        update: writes,
        delete: writes,
        transaction,
    };
    return { db, writes, transaction };
}

describe('triggerAgreement with a base request type', () => {
    it('rejects the generic Request before running logic or touching state', async () => {
        const { db, writes, transaction } = fakeDb();
        const err: any = await triggerAgreement(createLegacyPolicyContext(db), 7, { $class: GENERIC_REQUEST })
            .catch((e) => e);

        expect(err).toBeInstanceOf(InvalidPayloadError);
        expect(err.message).toContain('is a base request type');
        expect(err.details).toEqual({ agreementId: 7, expectedTypes: [REQUEST] });
        expect(transaction).not.toHaveBeenCalled();
        expect(writes).not.toHaveBeenCalled();
    }, 60000);

    it('still lets the template-specific request through', async () => {
        const { db, transaction } = fakeDb();
        const body = {
            $class: REQUEST,
            forceMajeure: false,
            agreedDelivery: '2024-01-01T00:00:00Z',
            deliveredAt: '2024-01-15T00:00:00Z',
            goodsValue: 1000,
        };

        await expect(triggerAgreement(createLegacyPolicyContext(db), 7, body)).rejects.toBe(REACHED_TRANSACTION);
        expect(transaction).toHaveBeenCalledTimes(1);
    }, 60000);

    it('lists only the specific types for an unknown $class', async () => {
        const { db } = fakeDb();
        const err: any = await triggerAgreement(createLegacyPolicyContext(db), 7, { $class: 'org.example.Nope' })
            .catch((e) => e);

        expect(err).toBeInstanceOf(InvalidPayloadError);
        expect(err.message).toBe(`Invalid request type: org.example.Nope. Expected one of: ${REQUEST}`);
    }, 60000);
});
