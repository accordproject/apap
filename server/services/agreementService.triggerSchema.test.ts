import { describe, it, expect, beforeAll, jest } from '@jest/globals';
import path from 'path';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { Agreement, Template } from '../db/schema';
import { extractTemplateForDatabase } from '../handlers/templatebuilder';
import { concertoValidation } from '../handlers/concertovalidation';
import { getAgreementTriggerSchema } from './agreementService';
import { CodeGen } from '@accordproject/concerto-codegen';
import { AgreementNotFoundError, AgreementTriggerSchemaError, ServiceError, TemplateNotFoundError } from './errors';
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
    it('lists the most specific request types trigger accepts, leaving out the generic Request', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const result = await getAgreementTriggerSchema(context(db), 7);

        expect(result.agreementId).toBe(7);
        expect(apTemplate.getRequestTypes()).toEqual([GENERIC_REQUEST, REQUEST]);
        expect(result.requestTypes).toEqual([REQUEST]);
    }, 60000);

    it('keeps the generic Request when it is the only type trigger accepts', async () => {
        const spy = jest.spyOn(ApTemplate.prototype, 'getRequestTypes').mockReturnValue([GENERIC_REQUEST]);
        try {
            const { db } = fakeDb([agreementRow()], [templateRow]);
            expect((await getAgreementTriggerSchema(context(db), 7)).requestTypes).toEqual([GENERIC_REQUEST]);
        } finally {
            spy.mockRestore();
        }
    }, 60000);

    it('returns each type definition once, in a single self-contained schema', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const { schema, requestTypes } = await getAgreementTriggerSchema(context(db), 7) as any;

        expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
        expect(Object.keys(schema)).toEqual(['$schema', 'definitions']);
        for (const fqn of requestTypes) expect(schema.definitions[fqn]).toBeDefined();
        // Every $ref points inside the same document.
        const refs = JSON.stringify(schema).match(/"\$ref":"[^"]+"/g) ?? [];
        for (const ref of refs) {
            const target = ref.slice('"$ref":"#/definitions/'.length, -1);
            expect(schema.definitions[target]).toBeDefined();
        }
    }, 60000);

    it('describes required and optional request fields, including inherited ones', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const schema: any = ((await getAgreementTriggerSchema(context(db), 7)).schema as any).definitions[REQUEST];

        expect(schema.type).toBe('object');
        expect(schema.properties.$class.default).toBe(REQUEST);
        expect(schema.required).toEqual(['$class', 'forceMajeure', 'agreedDelivery', 'goodsValue']);
        expect(schema.required).not.toContain('deliveredAt');
        expect(schema.properties.deliveredAt).toEqual({ format: 'date-time', type: 'string' });
        expect(schema.properties.goodsValue).toEqual({ type: 'number' });
    }, 60000);

    it('describes a request built from the schema that passes trigger validation', async () => {
        const { db } = fakeDb([agreementRow()], [templateRow]);
        const schema: any = ((await getAgreementTriggerSchema(context(db), 7)).schema as any).definitions[REQUEST];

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
        expect(result.requestTypes).toEqual([REQUEST]);
    }, 60000);

    it('turns a schema generation failure into a typed 500', async () => {
        const spy = jest.spyOn(CodeGen.JSONSchemaVisitor.prototype as any, 'visitModelManager')
            .mockImplementation(() => { throw new Error('unsupported type'); });
        try {
            const { db } = fakeDb([agreementRow()], [templateRow]);
            const err: any = await getAgreementTriggerSchema(context(db), 7).catch((e) => e);
            expect(err).toBeInstanceOf(AgreementTriggerSchemaError);
            expect(err.statusCode).toBe(500);
            expect(err.toJSON().error).toMatchObject({
                code: 'AGREEMENT_TRIGGER_SCHEMA_FAILED',
                details: { agreementId: 7, reason: 'unsupported type' },
            });
        } finally {
            spy.mockRestore();
        }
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
