import { SignJWT } from 'jose';
import { JwtAdapter } from './jwtAdapter';

const config = {
    secret: 'a-demo-secret-that-is-at-least-32-characters',
    issuer: 'https://issuer.example.com/',
    audience: 'apap-a2a',
};

async function token(
    claims: Record<string, unknown> = {},
    secret = config.secret,
): Promise<string> {
    return new SignJWT({
        scope: 'apap:templates:read apap:agreements:read',
        roles: ['agent'],
        orgId: 'org-1',
        ...claims,
    })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject('did:example:agent')
        .setIssuer(config.issuer)
        .setAudience(config.audience)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(secret));
}

describe('JwtAdapter', () => {
    const adapter = new JwtAdapter(config);

    test('verifies a JWT into the common principal shape', async () => {
        const principal = await adapter.authenticate({ authorization: `Bearer ${await token()}` });
        expect(principal).toMatchObject({
            sub: 'did:example:agent',
            orgId: 'org-1',
            roles: ['agent'],
            scopes: ['apap:templates:read', 'apap:agreements:read'],
            isAuthenticated: true,
            userName: 'did:example:agent',
        });
    });

    test('rejects missing and malformed tokens', async () => {
        await expect(adapter.authenticate({})).rejects.toMatchObject({ code: 'MISSING_TOKEN' });
        await expect(adapter.authenticate({ authorization: 'Basic abc' }))
            .rejects.toMatchObject({ code: 'MALFORMED_AUTHORIZATION' });
        await expect(adapter.authenticate({ authorization: 'Bearer two.parts' }))
            .rejects.toMatchObject({ code: 'MALFORMED_TOKEN' });
    });

    test.each<[string, string | string[], string]>([
        ['an empty header', '', 'MISSING_TOKEN'],
        ['an array header', ['Bearer a.b.c'], 'MISSING_TOKEN'],
        ['a scheme with no token', 'Bearer', 'MALFORMED_AUTHORIZATION'],
        ['no space after the scheme', 'Bearera.b.c', 'MALFORMED_AUTHORIZATION'],
        ['extra text after the token', 'Bearer a.b.c extra', 'MALFORMED_AUTHORIZATION'],
        ['too many token parts', 'Bearer a.b.c.d', 'MALFORMED_TOKEN'],
    ])('rejects %s', async (_name, authorization, code) => {
        await expect(adapter.authenticate({ authorization }))
            .rejects.toMatchObject({ code });
    });

    test('accepts any scheme casing and multiple spaces', async () => {
        await expect(adapter.authenticate({ authorization: `bEaReR   ${await token()}` }))
            .resolves.toMatchObject({ sub: 'did:example:agent' });
    });

    test('rejects expired, wrong-audience, wrong-issuer, and bad-signature JWTs', async () => {
        const expired = await new SignJWT({})
            .setProtectedHeader({ alg: 'HS256' })
            .setSubject('agent')
            .setIssuer(config.issuer)
            .setAudience(config.audience)
            .setExpirationTime(Math.floor(Date.now() / 1000) - 120)
            .sign(new TextEncoder().encode(config.secret));
        await expect(adapter.authenticate({ authorization: `Bearer ${expired}` }))
            .rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
        await expect(new JwtAdapter({ ...config, audience: 'wrong' }).authenticate({ authorization: `Bearer ${await token()}` }))
            .rejects.toMatchObject({ code: 'AUDIENCE_MISMATCH' });
        await expect(new JwtAdapter({ ...config, issuer: 'https://wrong.example.com/' }).authenticate({ authorization: `Bearer ${await token()}` }))
            .rejects.toMatchObject({ code: 'ISSUER_MISMATCH' });
        await expect(adapter.authenticate({ authorization: `Bearer ${await token({}, 'another-secret-that-is-long-enough-123')}` }))
            .rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    });

    describe('60-second clock tolerance on exp', () => {
        // Freeze time so the boundary does not depend on how fast the test runs.
        const now = 1_800_000_000;

        beforeEach(() => {
            jest.useFakeTimers().setSystemTime(now * 1000);
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        const tokenExpiredFor = (seconds: number) =>
            new SignJWT({})
                .setProtectedHeader({ alg: 'HS256' })
                .setSubject('agent')
                .setIssuer(config.issuer)
                .setAudience(config.audience)
                .setExpirationTime(now - seconds)
                .sign(new TextEncoder().encode(config.secret));

        test('accepts a token that expired 59 seconds ago', async () => {
            await expect(adapter.authenticate({ authorization: `Bearer ${await tokenExpiredFor(59)}` }))
                .resolves.toMatchObject({ sub: 'agent', isAuthenticated: true });
        });

        test('rejects a token that expired 60 seconds ago', async () => {
            await expect(adapter.authenticate({ authorization: `Bearer ${await tokenExpiredFor(60)}` }))
                .rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
        });
    });

    test('rejects alg none before verification', async () => {
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const unsigned = `${encode({ alg: 'none' })}.${encode({ sub: 'agent', exp: 9999999999 })}.`;
        await expect(adapter.authenticate({ authorization: `Bearer ${unsigned}` }))
            .rejects.toMatchObject({ code: 'ALG_NOT_ALLOWED' });
    });

    test('rejects a token before nbf', async () => {
        const notActive = await new SignJWT({})
            .setProtectedHeader({ alg: 'HS256' })
            .setSubject('agent')
            .setIssuer(config.issuer)
            .setAudience(config.audience)
            .setNotBefore('5m')
            .setExpirationTime('10m')
            .sign(new TextEncoder().encode(config.secret));
        await expect(adapter.authenticate({ authorization: `Bearer ${notActive}` }))
            .rejects.toMatchObject({ code: 'TOKEN_NOT_ACTIVE' });
    });

    test('requires exp and sub', async () => {
        const key = new TextEncoder().encode(config.secret);
        const noExp = await new SignJWT({})
            .setProtectedHeader({ alg: 'HS256' })
            .setSubject('agent')
            .setIssuer(config.issuer)
            .setAudience(config.audience)
            .sign(key);
        const noSub = await new SignJWT({})
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuer(config.issuer)
            .setAudience(config.audience)
            .setExpirationTime('5m')
            .sign(key);
        await expect(adapter.authenticate({ authorization: `Bearer ${noExp}` }))
            .rejects.toMatchObject({ code: 'EXPIRATION_REQUIRED' });
        await expect(adapter.authenticate({ authorization: `Bearer ${noSub}` }))
            .rejects.toMatchObject({ code: 'SUBJECT_REQUIRED' });
    });

    test.each([12345, true, ['agent'], { id: 'agent' }])('rejects a non-string sub (%p)', async (sub) => {
        const nonStringSub = await new SignJWT({ sub } as Record<string, unknown>)
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuer(config.issuer)
            .setAudience(config.audience)
            .setExpirationTime('5m')
            .sign(new TextEncoder().encode(config.secret));
        await expect(adapter.authenticate({ authorization: `Bearer ${nonStringSub}` }))
            .rejects.toMatchObject({ code: 'SUBJECT_REQUIRED' });
    });

    test.each(['', '   '])('falls back to scopes when scope is %p', async (scope) => {
        const principal = await adapter.authenticate({
            authorization: `Bearer ${await token({ scope, scopes: ['apap:agreements:trigger'] })}`,
        });
        expect(principal.scopes).toEqual(['apap:agreements:trigger']);
    });

    test('prefers a non-empty scope over scopes', async () => {
        const principal = await adapter.authenticate({
            authorization: `Bearer ${await token({ scope: 'apap:templates:read', scopes: ['apap:agreements:trigger'] })}`,
        });
        expect(principal.scopes).toEqual(['apap:templates:read']);
    });
});
