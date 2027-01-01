import { AuthenticatedPrincipal, DevelopmentPrincipal } from '../auth/types';
import type { Database } from '../db/client';
import {
    authorize,
    createPolicyContext,
    createPublicPolicyContext,
    registerAuthorizationPolicy,
    ScopeAuthorizationPolicy,
} from './policy';

const db = {} as Database;

function authenticated(scopes: string[]) {
    return createPolicyContext(
        db,
        new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], scopes, {}),
    );
}

describe('central authorization policy', () => {
    test('requires the exact operation scope', async () => {
        const policy = new ScopeAuthorizationPolicy();

        expect(() => policy.authorize(
            authenticated(['apap:templates:read']),
            'templates:read',
            { type: 'template', id: 1 },
        )).not.toThrow();

        for (const scopes of [['*'], ['apap:templates:*'], []]) {
            try {
                policy.authorize(
                    authenticated(scopes),
                    'templates:read',
                    { type: 'template', id: 1 },
                );
                throw new Error('Expected authorization to fail.');
            } catch (error) {
                expect(error).toMatchObject({
                    code: 'INSUFFICIENT_SCOPE',
                    details: { requiredScope: 'apap:templates:read' },
                });
            }
        }
    });

    test('preserves legacy REST/MCP access only for DevelopmentPrincipal', async () => {
        const policy = new ScopeAuthorizationPolicy();
        const context = createPolicyContext(db, new DevelopmentPrincipal());

        expect(() => policy.authorize(
            context,
            'agreements:trigger',
            { type: 'agreement', id: 7 },
        )).not.toThrow();
    });

    test('keeps intentionally public protocol access authorized independently of legacy migration', async () => {
        const context = createPublicPolicyContext(db);

        await expect(authorize(
            context,
            'agreements:convert',
            { type: 'agreement', id: 7 },
        )).resolves.toBeUndefined();
    });

    test('passes context, action, and resource through the central seam', async () => {
        const customPolicy = { authorize: jest.fn() };
        const restore = registerAuthorizationPolicy(customPolicy);
        const context = authenticated(['custom']);

        try {
            await authorize(context, 'agreements:read', { type: 'agreement', id: 9 });
            expect(customPolicy.authorize).toHaveBeenCalledWith(
                context,
                'agreements:read',
                { type: 'agreement', id: 9 },
            );
        } finally {
            restore();
        }
    });

    test.each([
        ['agreements:create', 'apap:agreements:write', { type: 'agreement-collection' as const }],
        ['agreements:update', 'apap:agreements:write', { type: 'agreement' as const, id: 1 }],
        ['agreements:delete', 'apap:agreements:write', { type: 'agreement' as const, id: 1 }],
        ['sharedmodels:list', 'apap:sharedmodels:read', { type: 'sharedmodel-collection' as const }],
        ['sharedmodels:read', 'apap:sharedmodels:read', { type: 'sharedmodel' as const, id: 1 }],
        ['sharedmodels:create', 'apap:sharedmodels:write', { type: 'sharedmodel-collection' as const }],
        ['sharedmodels:update', 'apap:sharedmodels:write', { type: 'sharedmodel' as const, id: 1 }],
        ['sharedmodels:delete', 'apap:sharedmodels:write', { type: 'sharedmodel' as const, id: 1 }],
    ])('enforces exact scope %s -> %s', (action, requiredScope, resource) => {
        const policy = new ScopeAuthorizationPolicy();

        expect(() => policy.authorize(
            authenticated([requiredScope]),
            action as any,
            resource,
        )).not.toThrow();

        expect(() => policy.authorize(
            authenticated([]),
            action as any,
            resource,
        )).toThrow(expect.objectContaining({
            code: 'INSUFFICIENT_SCOPE',
            details: expect.objectContaining({ action, requiredScope }),
        }));
    });
});
