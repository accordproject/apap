import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import path from 'path';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { Agreement, Template } from '../db/schema';
import { extractTemplateForDatabase } from '../handlers/templatebuilder';
import { concertoValidation } from '../handlers/concertovalidation';
import { getAgreementTriggerSchema } from './agreementService';
import { AgreementNotFoundError, ServiceError, TemplateNotFoundError } from './errors';
import { createLegacyPolicyContext, registerAuthorizationPolicy } from './policy';

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
const REQUEST = 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest';
const GENERIC_REQUEST = 'org.accordproject.runtime@0.2.0.Request';

let templateRow: any;
let apTemplate: ApTemplate;

beforeAll(async () => {
    apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
    templateRow = { id: 1, ...extractTemplateForDatabase(apTemplate as any, 'test://template/latedelivery', apTemplate.getHash()) };
}, 60000);

function agreementRow(overrides: Record<string, unknown> = {}) {
    return {
        id: 7,
        uri: 'test://agreement/7',
        data: {},
        template: 'resource:org.accordproject.protocol@1.0.0.Template#test%3A%2F%2Ftemplate%2Flatedelivery',
        templateHash: null as string | null,
        state: { count: 3 },
        agreementStatus: 'DRAFT',
        ...overrides,
    };
}

// Answers the two lookups resolveAgreementRuntime makes and records any write.
function fakeDb(agreements: any[], templates: any[]) {
    const writes = jest.fn();
    const db: any = {
        select: () => ({
            from: (table: unknown) => ({
                where: () => ({
                    limit: async () => (table === Agreement ? agreements : table === Template ? templates : []),
                }),
            }),
        }),
        insert: writes,
        update: writes,
        delete: writes,
        transaction: writes,
    };
    return { db, writes };
}

function context(db: any) {
    return createLegacyPolicyContext(db);
}

describe('getAgreementTriggerSchema', () => {
    it('lists the request types trigger accepts, with a schema for each', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const result = await getAgreementTriggerSchema(context(db), 7);

        expect(result.agreementId).toBe(7);
        expect(Object.keys(result.requestTypes)).toEqual(apTemplate.getRequestTypes());
        expect(Object.keys(result.requestTypes)).toEqual([GENERIC_REQUEST, REQUEST]);
    }, 60000);

    it('describes required and optional request fields, including inherited ones', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const schema: any = (await getAgreementTriggerSchema(context(db), 7)).requestTypes[REQUEST];

        expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
        expect(schema.type).toBe('object');
        expect(schema.properties.$class.default).toBe(REQUEST);
        expect(schema.required).toEqual(['$class', 'forceMajeure', 'agreedDelivery', 'goodsValue']);
        expect(schema.required).not.toContain('deliveredAt');
        expect(schema.properties.deliveredAt).toEqual({ format: 'date-time', type: 'string' });
        expect(schema.properties.goodsValue).toEqual({ type: 'number' });
    }, 60000);

    it('describes a request built from the schema that passes trigger validation', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const schema: any = (await getAgreementTriggerSchema(context(db), 7)).requestTypes[REQUEST];

        const sample: Record<string, unknown> = { $class: schema.properties.$class.default };
        for (const name of schema.required.filter((n: string) => n !== '$class')) {
            const prop = schema.properties[name];
            sample[name] = prop.format === 'date-time' ? '2024-01-01T00:00:00Z'
                : prop.type === 'boolean' ? false
                : prop.type === 'number' ? 100
                : 'x';
        }

        const validation = await concertoValidation(REQUEST, sample, apTemplate.getModelManager() as any);
        expect(validation.success).toBe(true);
    }, 60000);

    it('resolves the template by hash when the agreement has one', async () => {
        const { db } = fakeDb([agreementRow({ templateHash: templateRow.hash, template: 'resource:x#unused' })], [templateRow]);
        const result = await getAgreementTriggerSchema(context(db), 7);
        expect(Object.keys(result.requestTypes)).toContain(REQUEST);
    }, 60000);

    it('does not write to the database', async () => {
        const { db, writes } = fakeDb([agreementRow()], [templateRow]);
        await getAgreementTriggerSchema(context(db), 7);
        expect(writes).not.toHaveBeenCalled();
    }, 60000);

    it('throws AgreementNotFoundError for an unknown agreement', async () => {
        const { db } = fakeDb([], [templateRow]);
        await expect(getAgreementTriggerSchema(context(db), 404)).rejects.toBeInstanceOf(AgreementNotFoundError);
    });

    it('throws TemplateNotFoundError when the bound template is missing', async () => {
        const { db } = fakeDb([agreementRow()], []);
        await expect(getAgreementTriggerSchema(context(db), 7)).rejects.toBeInstanceOf(TemplateNotFoundError);
    });

    it('checks agreements:read before touching the database', async () => {
        const authorize = jest.fn(() => {
            throw new ServiceError('INSUFFICIENT_SCOPE', 403, 'denied');
        });
        const restore = registerAuthorizationPolicy({ authorize } as any);
        try {
            const { db } = fakeDb([agreementRow()], [templateRow]);
            const select = jest.spyOn(db, 'select');
            await expect(getAgreementTriggerSchema(context(db), 7)).rejects.toMatchObject({ statusCode: 403 });
            expect(authorize).toHaveBeenCalledWith(expect.anything(), 'agreements:read', { type: 'agreement', id: 7 });
            expect(select).not.toHaveBeenCalled();
        } finally {
            restore?.();
        }
    });
});
