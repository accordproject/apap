import type { Database } from '../db/client';
import { AuthenticatedPrincipal } from '../auth/types';
import { ApapA2AService } from './a2aService';
import { createPolicyContext } from './policy';

const db = {} as Database;

function principal(scopes: string[]) {
    return new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], scopes, {});
}

function context(scopes: string[]) {
    return createPolicyContext(db, principal(scopes));
}

describe('ApapA2AService', () => {
    test.each(['templates', 'agreements'])('distinguishes full and final pages of %s', async (collection) => {
        const rows = [1, 2, 3, 4, 5, 6].map(id => ({ id, uri: `apap://${collection}/${id}` }));
        const query = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            limit: (limit: number) => ({
                offset: (offset: number) => rows.slice(offset, offset + limit),
            }),
        };
        const ctx = createPolicyContext(query as unknown as Database, principal([`apap:${collection}:read`]));
        const service = new ApapA2AService();
        const page = (offset: number) => service.execute(ctx, {
            skillId: `list-${collection}`, input: { limit: 2, offset },
        });

        const middle = await page(2);
        expect(middle).toMatchObject({
            result: [{ uri: rows[2].uri }, { uri: rows[3].uri }],
            pagination: { hasMore: true, nextOffset: 4 },
        });
        const last = await page(middle.pagination.nextOffset);
        expect(last).toMatchObject({ result: [{ uri: rows[4].uri }, { uri: rows[5].uri }] });
        expect(last.pagination).toStrictEqual({ hasMore: false });
    });

    test('maps a read skill to the shared service operation', async () => {
        const row = { id: 1, uri: 'apap://templates/1' };
        const listTemplates = jest.fn().mockResolvedValue({ items: [row], hasMore: false });
        const service = new ApapA2AService({ listTemplates } as any);

        const result = await service.execute(
            context(['apap:templates:read']),
            { skillId: 'list-templates', input: { limit: 10, offset: 2 } },
        );
        expect(result).toEqual({
            skillId: 'list-templates',
            pagination: { hasMore: false },
            result: [expect.objectContaining({
                $class: 'org.accordproject.protocol@1.0.0.Template',
                $identifier: row.uri,
                uri: row.uri,
            })],
        });
        expect((result.result as any[])[0]).not.toHaveProperty('id');
        expect(listTemplates).toHaveBeenCalledWith(
            expect.objectContaining({ db, principal: expect.objectContaining({ sub: 'agent-1' }) }),
            { limit: 10, offset: 2 },
        );
    });

    test('passes the principal through the service authorization seam', async () => {
        const actorContext = context(['apap:agreements:read']);
        const getAgreementById = jest.fn().mockResolvedValue({ id: 7 });
        const service = new ApapA2AService({ getAgreementById } as any);

        await service.execute(actorContext, { skillId: 'get-agreement', input: { id: 7 } });
        expect(getAgreementById).toHaveBeenCalledWith(actorContext, 7);
    });

    test('rejects insufficient scope in the shared service before touching the database', async () => {
        const service = new ApapA2AService();

        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'list-agreements', input: {} },
        )).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE', statusCode: 403 });
    });

    test('accepts the exact scope required by a shared operation', async () => {
        const getTemplateById = jest.fn().mockResolvedValue({ id: 2 });
        const service = new ApapA2AService({ getTemplateById } as any);
        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'get-template', input: { id: 2 } },
        )).resolves.toMatchObject({ skillId: 'get-template' });
    });

    test('validates invocation input and supported skills', async () => {
        const service = new ApapA2AService();
        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'get-template', input: { id: 'not-an-id' } },
        )).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
        await expect(service.execute(
            context(['apap:templates:read']),
            { skillId: 'unknown-skill', input: {} },
        )).rejects.toMatchObject({
            code: 'INVALID_PAYLOAD',
            details: { supportedSkills: expect.not.arrayContaining(['unknown-skill']) },
        });
    });

    test.each([
        ['get-agreement', 'apap:agreements:read', 'getAgreementByUri'],
        ['get-template', 'apap:templates:read', 'getTemplateByUri'],
    ])('%s accepts the URI returned by its list skill', async (skillId, scope, operationName) => {
        const uri = 'lesson:123';
        const getByUri = jest.fn().mockResolvedValue({ id: 7, uri });
        const service = new ApapA2AService({ [operationName]: getByUri } as any);

        const result = await service.execute(
            context([scope]),
            { skillId, input: { id: uri } },
        );

        expect(getByUri).toHaveBeenCalledWith(expect.anything(), uri);
        expect(result).toMatchObject({ skillId, result: { uri } });
    });

    test('maps create-agreement input to createAgreement and returns id with Concerto-serialized agreement', async () => {
        const agreement = { uri: 'apap://test', template: 'https://test.cta', data: {}, agreementStatus: 'DRAFT' };
        const createAgreement = jest.fn().mockResolvedValue({ id: 99, ...agreement, templateHash: 'abc123' });
        const service = new ApapA2AService({ createAgreement } as any);

        const result = await service.execute(
            context(['apap:agreements:write']),
            { skillId: 'create-agreement', input: { agreement } },
        );

        expect(createAgreement).toHaveBeenCalledWith(
            expect.objectContaining({ db, principal: expect.objectContaining({ sub: 'agent-1' }) }),
            agreement,
        );
        expect(result).toEqual({
            skillId: 'create-agreement',
            result: {
                id: 99,
                agreement: expect.objectContaining({
                    $class: 'org.accordproject.protocol@1.0.0.Agreement',
                    uri: 'apap://test',
                }),
            },
        });
        expect((result.result as any).agreement.templateHash).toBeUndefined();
    });

    test('rejects create-agreement with INSUFFICIENT_SCOPE when apap:agreements:write is missing', async () => {
        const createAgreement = jest.fn();
        const service = new ApapA2AService({ createAgreement } as any);

        await expect(service.execute(
            context(['apap:agreements:read']),
            { skillId: 'create-agreement', input: { agreement: { uri: 'apap://test' } } },
        )).rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
        expect(createAgreement).not.toHaveBeenCalled();
    });

    test('rejects create-agreement with INVALID_PAYLOAD when agreement is missing or non-object', async () => {
        const createAgreement = jest.fn();
        const service = new ApapA2AService({ createAgreement } as any);

        await expect(service.execute(
            context(['apap:agreements:write']),
            { skillId: 'create-agreement', input: {} },
        )).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
        expect(createAgreement).not.toHaveBeenCalled();
    });

    test('maps trigger input without losing the request payload', async () => {
        const triggerAgreement = jest.fn().mockResolvedValue({ response: 'ok' });
        const service = new ApapA2AService({ triggerAgreement } as any);
        const request = { $class: 'org.example.Request', amount: 10 };

        await service.execute(
            context(['apap:trigger:invoke']),
            { skillId: 'trigger-agreement', input: { id: 3, request } },
        );
        expect(triggerAgreement).toHaveBeenCalledWith(
            expect.objectContaining({ db, principal: expect.objectContaining({ sub: 'agent-1' }) }),
            3,
            request,
        );
    });
    describe.each([
        ['get-template', 'apap:templates:read', 'getTemplateById'],
        ['get-agreement', 'apap:agreements:read', 'getAgreementById'],
        ['trigger-agreement', 'apap:trigger:invoke', 'triggerAgreement'],
    ])('%s identifier validation', (skillId, scope, operationName) => {
        test.each([true, false, [1], [2], [], null, {}, '', ' ', 'abc', 0, -1, 1.5, 2147483648, '2147483648', '9007199254740991', '9007199254740993'])('rejects %p before the operation', async (id) => {
            const operation = jest.fn().mockResolvedValue({});
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await expect(service.execute(context([scope]), { skillId, input: { id, ...(skillId === 'trigger-agreement' ? { request: {} } : {}) } }))
                .rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
            expect(operation).not.toHaveBeenCalled();
        });
        test.each([[1, 1], ['1', 1], ['1.0', 1], ['1e2', 100], [2147483647, 2147483647], ['2147483647', 2147483647]])('accepts %p as %p', async (id, expected) => {
            const operation = jest.fn().mockResolvedValue({});
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await service.execute(context([scope]), { skillId, input: { id, ...(skillId === 'trigger-agreement' ? { request: {} } : {}) } });
            expect(operation).toHaveBeenCalledTimes(1);
            expect(operation.mock.calls[0][1]).toBe(expected);
        });
    });

    describe.each([
        ['list-templates', 'apap:templates:read', 'listTemplates'],
        ['list-agreements', 'apap:agreements:read', 'listAgreements'],
    ])('%s paging validation', (skillId, scope, operationName) => {
        test.each([
            ['limit', true], ['limit', false], ['limit', [5]], ['limit', []], ['limit', null], ['limit', {}],
            ['limit', ''], ['limit', 'abc'], ['limit', 0], ['limit', 101], ['limit', 1.5],
            ['offset', true], ['offset', [5]], ['offset', null], ['offset', {}], ['offset', ''], ['offset', ' '], ['offset', 'abc'], ['offset', -1], ['offset', 1.5], ['offset', 2147483648], ['offset', '2147483648'],
        ])('rejects %s %p before the operation', async (field, value) => {
            const operation = jest.fn().mockResolvedValue({ items: [], hasMore: false });
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await expect(service.execute(context([scope]), { skillId, input: { [field]: value } }))
                .rejects.toMatchObject({ code: 'INVALID_PAYLOAD' });
            expect(operation).not.toHaveBeenCalled();
        });
        test.each([
            [{}, {}],
            [{ limit: 1, offset: 0 }, { limit: 1, offset: 0 }],
            [{ limit: '100', offset: '5' }, { limit: 100, offset: 5 }],
            [{ limit: '1e1', offset: '2.0' }, { limit: 10, offset: 2 }],
        ])('accepts %p as %p', async (input, expected) => {
            const operation = jest.fn().mockResolvedValue({ items: [], hasMore: false });
            const service = new ApapA2AService({ [operationName]: operation } as any);
            await service.execute(context([scope]), { skillId, input });
            expect(operation).toHaveBeenCalledTimes(1);
            expect(operation.mock.calls[0][1]).toEqual(expected);
        });
    });

});

describe('Explicit null skill input', () => {
    test.each([
        ['list-templates', 'apap:templates:read', 'listTemplates'],
        ['list-agreements', 'apap:agreements:read', 'listAgreements'],
    ])('%s rejects null before invoking its operation',
        async (skillId, scope, operationName) => {
            const operation = jest.fn().mockResolvedValue({ items: [], hasMore: false });
            const service = new ApapA2AService({
                [operationName]: operation,
            });

            await expect(service.execute(
                context([scope]),
                { skillId, input: null },
            )).rejects.toMatchObject({
                code: 'INVALID_PAYLOAD',
            });

            expect(operation).not.toHaveBeenCalled();
        },
    );

    test.each([
        ['list-templates', 'apap:templates:read', 'listTemplates'],
        ['list-agreements', 'apap:agreements:read', 'listAgreements'],
    ])('%s still accepts omitted input',
        async (skillId, scope, operationName) => {
            const operation = jest.fn().mockResolvedValue({ items: [], hasMore: false });
            const service = new ApapA2AService({
                [operationName]: operation,
            });

            await expect(service.execute(
                context([scope]),
                { skillId },
            )).resolves.toEqual({
                skillId,
                result: [],
                pagination: { hasMore: false },
            });

            expect(operation).toHaveBeenCalledTimes(1);
            expect(operation.mock.calls[0][1]).toEqual({});
        },
    );
});
