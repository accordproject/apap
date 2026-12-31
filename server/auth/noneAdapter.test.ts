import { NoneAdapter } from './noneAdapter';
import { DevelopmentPrincipal } from './types';

describe('NoneAdapter', () => {
    const adapter = new NoneAdapter();

    test('exposes none metadata and no security scheme', () => {
        expect(adapter.name).toBe('none');
        expect(adapter.securitySchemeName).toBeUndefined();
        expect(adapter.describeScheme()).toBeUndefined();
    });

    test('authenticates any request as an unauthenticated DevelopmentPrincipal', async () => {
        const principal = await adapter.authenticate({ authorization: 'Bearer ignored' });

        expect(principal).toBeInstanceOf(DevelopmentPrincipal);
        expect(principal).toMatchObject({
            sub: 'anonymous',
            userName: 'anonymous',
            orgId: undefined,
            roles: [],
            scopes: ['*'],
            raw: {},
            isAuthenticated: false,
        });
    });
});