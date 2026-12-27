import request from 'supertest';
import express from 'express';
import { SignJWT } from 'jose';
import { jest } from '@jest/globals';
import { JwtAdapter } from '../auth/jwtAdapter';
import { NoneAdapter } from '../auth/noneAdapter';
import { createLegacyPolicyContext } from '../services/policy';
import {
    createMcpRouter,
    evictExpiredSessions,
    resolvePrincipalOwner,
    sessionLastActivity,
    sessionPrincipals,
    transports,
} from './mcp';

const TEST_SECRET = '0123456789abcdef0123456789abcdef';
const TEST_ISSUER = 'https://auth.example.test';
const TEST_AUDIENCE = 'https://apap.example.test';

async function signJwt(claims: {
    sub: string;
    orgId?: string;
    scopes?: string[];
}): Promise<string> {
    const payload: Record<string, unknown> = {
        scope: (claims.scopes ?? []).join(' '),
    };
    if (claims.orgId !== undefined) {
        payload.orgId = claims.orgId;
    }
    return new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(claims.sub)
        .setIssuer(TEST_ISSUER)
        .setAudience(TEST_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(TEST_SECRET));
}

function createTestDb(templateRow?: Record<string, unknown>) {
    const rows = templateRow ? [templateRow] : [];
    const limitMock = jest.fn<any>().mockResolvedValue(rows);
    const orderByMock = jest.fn<any>().mockReturnValue({ limit: limitMock });
    const whereMock = jest.fn<any>().mockReturnValue({ limit: limitMock, orderBy: orderByMock });
    const fromMock = jest.fn<any>().mockReturnValue({ where: whereMock, limit: limitMock, orderBy: orderByMock });
    const selectMock = jest.fn<any>().mockReturnValue({ from: fromMock });
    return { select: selectMock } as any;
}

function createTestApp(options: {
    adapter: JwtAdapter | NoneAdapter;
    rejectUnauthenticated?: boolean;
    db?: any;
}) {
    const app = express();
    app.use(express.json());
    const db = options.db ?? createTestDb();
    app.use((_req, res, next) => {
        res.locals.db = db;
        res.locals.policyContext = createLegacyPolicyContext(db);
        next();
    });
    app.use('/', createMcpRouter({
        authAdapter: options.adapter,
        rejectUnauthenticated: options.rejectUnauthenticated,
    }));
    return app;
}

const INITIALIZE_BODY = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mcp-auth-test', version: '1.0.0' },
    },
};

describe('MCP Auth & Session Binding', () => {
    let warnSpy: ReturnType<typeof jest.spyOn>;
    let logSpy: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
        logSpy.mockRestore();
        for (const sid of Object.keys(transports)) {
            try {
                transports[sid]?.close?.();
            } catch {
                // ignore cleanup errors in tests
            }
            delete transports[sid];
        }
        for (const sid of Object.keys(sessionLastActivity)) {
            delete sessionLastActivity[sid];
        }
        for (const sid of Object.keys(sessionPrincipals)) {
            delete sessionPrincipals[sid];
        }
    });

    test('rejects unauthenticated /mcp requests with 401 when JwtAdapter is configured', async () => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const app = createTestApp({ adapter, rejectUnauthenticated: true });

        const res = await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);

        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer realm="apap-mcp", error="invalid_token"');
        expect(res.body).toEqual({
            error: {
                code: 'MISSING_TOKEN',
                message: 'A Bearer token is required.',
            },
        });
    });

    test('rejects NoneAdapter when rejectUnauthenticated is true', async () => {
        const app = createTestApp({
            adapter: new NoneAdapter(),
            rejectUnauthenticated: true,
        });

        const res = await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);

        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED_PRINCIPAL');
    });

    test('binds initialized session to (orgId, sub) and rejects cross-principal reuse with 403', async () => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const app = createTestApp({ adapter, rejectUnauthenticated: true });

        const tokenA = await signJwt({ sub: 'agent-a', orgId: 'org-1', scopes: ['apap:templates:read'] });
        const tokenB = await signJwt({ sub: 'agent-b', orgId: 'org-1', scopes: ['apap:templates:read'] });
        const tokenDifferentOrg = await signJwt({ sub: 'agent-a', orgId: 'org-2', scopes: ['apap:templates:read'] });

        const initRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenA}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);

        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers['mcp-session-id'];
        expect(sessionId).toBeDefined();
        expect(sessionPrincipals[sessionId]).toBe(JSON.stringify(['org-1', 'agent-a']));

        const initialActivity = sessionLastActivity[sessionId];

        // Different sub in same org -> 403
        const crossSubRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenB}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

        expect(crossSubRes.status).toBe(403);
        expect(crossSubRes.body.error.message).toContain('different principal');
        expect(sessionLastActivity[sessionId]).toBe(initialActivity);

        // Same sub in different org -> 403
        const crossOrgRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenDifferentOrg}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });

        expect(crossOrgRes.status).toBe(403);

        // Same (orgId, sub) -> 200
        const sameOwnerRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenA}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });

        expect(sameOwnerRes.status).toBe(200);
    });

    test('prevents orgId/sub tuple ambiguity between (acme, agent) and (undefined, acme:agent)', () => {
        const key1 = resolvePrincipalOwner({
            sub: 'agent',
            orgId: 'acme',
            roles: [],
            scopes: [],
            raw: {},
            isAuthenticated: true,
            userName: 'agent',
        });
        const key2 = resolvePrincipalOwner({
            sub: 'acme:agent',
            orgId: undefined,
            roles: [],
            scopes: [],
            raw: {},
            isAuthenticated: true,
            userName: 'acme:agent',
        });
        expect(key1).not.toBe(key2);
    });

    test('enforces authenticated principal scopes inside MCP tool callbacks', async () => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const mockTemplate: Record<string, unknown> = {
            id: 1,
            uri: 'ap://test@1.0.0#hash',
            author: 'test',
            displayName: 'Test',
            version: '1.0.0',
            description: 'desc',
            license: 'Apache-2.0',
            keywords: [],
            metadata: { $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata', runtime: 'cicero' },
            templateModel: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] },
            text: { $class: 'org.accordproject.protocol@1.0.0.TemplateText', templateMark: '' },
            logic: null,
            sampleRequest: null,
            hash: 'abc',
        };
        const app = createTestApp({
            adapter,
            rejectUnauthenticated: true,
            db: createTestDb(mockTemplate),
        });

        const tokenNoScope = await signJwt({ sub: 'reader-no-scope', scopes: [] });
        const initDenied = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenNoScope}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);
        const deniedSessionId = initDenied.headers['mcp-session-id'];

        const deniedCall = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenNoScope}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', deniedSessionId)
            .send({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: 'getTemplate', arguments: { templateId: '1' } },
            });

        expect(deniedCall.status).toBe(200);
        expect(deniedCall.text).toContain('INSUFFICIENT_SCOPE');

        const tokenWithScope = await signJwt({ sub: 'reader-with-scope', scopes: ['apap:templates:read'] });
        const initAllowed = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenWithScope}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);
        const allowedSessionId = initAllowed.headers['mcp-session-id'];

        const allowedCall = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${tokenWithScope}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', allowedSessionId)
            .send({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'getTemplate', arguments: { templateId: '1' } },
            });

        expect(allowedCall.status).toBe(200);
        expect(allowedCall.text).toContain('ap://test@1.0.0#hash');
    });

    test('cleans up sessionPrincipals on DELETE /mcp and evictExpiredSessions', async () => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const app = createTestApp({ adapter, rejectUnauthenticated: true });
        const token = await signJwt({ sub: 'cleanup-agent', orgId: 'org-1', scopes: [] });

        const init1 = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${token}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);
        const sid1 = init1.headers['mcp-session-id'];
        expect(sessionPrincipals[sid1]).toBeDefined();

        const delRes = await request(app)
            .delete('/mcp')
            .set('Authorization', `Bearer ${token}`)
            .set('mcp-session-id', sid1);
        expect(delRes.status).toBe(200);
        expect(sessionPrincipals[sid1]).toBeUndefined();

        const init2 = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${token}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);
        const sid2 = init2.headers['mcp-session-id'];
        expect(sessionPrincipals[sid2]).toBeDefined();

        sessionLastActivity[sid2] = 1;
        evictExpiredSessions(Date.now() + 60 * 60 * 1000);
        expect(sessionPrincipals[sid2]).toBeUndefined();
    });

    test('prefers req.mcpPrincipal over pre-existing legacy res.locals.policyContext when db was absent during auth', async () => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const mockDb = createTestDb();
        const app = express();
        app.use(express.json());
        // Simulate legacy policyContext set without res.locals.db so createMcpAuthMiddleware
        // cannot overwrite res.locals.policyContext directly.
        app.use((_req, res, next) => {
            res.locals.policyContext = createLegacyPolicyContext(mockDb);
            next();
        });
        app.use('/', createMcpRouter({ authAdapter: adapter, rejectUnauthenticated: true }));

        const token = await signJwt({ sub: 'real-agent', orgId: 'org-9', scopes: ['apap:templates:read'] });
        const initRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${token}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);

        expect(initRes.status).toBe(200);
        const sid = initRes.headers['mcp-session-id'];
        expect(sessionPrincipals[sid]).toBe(JSON.stringify(['org-9', 'real-agent']));
    });

    test('evaluates tool and resource authorization using current request scopes on an existing session', async () => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const mockTemplate: Record<string, unknown> = {
            id: 1,
            uri: 'ap://test@1.0.0#hash',
            author: 'test',
            displayName: 'Test',
            version: '1.0.0',
            description: 'desc',
            license: 'Apache-2.0',
            keywords: [],
            metadata: { $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata', runtime: 'cicero' },
            templateModel: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] },
            text: { $class: 'org.accordproject.protocol@1.0.0.TemplateText', templateMark: '' },
            logic: null,
            sampleRequest: null,
            hash: 'abc',
        };
        const app = createTestApp({
            adapter,
            rejectUnauthenticated: true,
            db: createTestDb(mockTemplate),
        });

        const broadToken = await signJwt({
            sub: 'same-agent',
            orgId: 'org-1',
            scopes: ['apap:templates:read', 'apap:agreements:read'],
        });
        const reducedToken = await signJwt({
            sub: 'same-agent',
            orgId: 'org-1',
            scopes: [],
        });

        const initRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${broadToken}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers['mcp-session-id'];

        // Broad token succeeds
        const allowedCall = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${broadToken}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: 'getTemplate', arguments: { templateId: '1' } },
            });
        expect(allowedCall.status).toBe(200);
        expect(allowedCall.text).toContain('ap://test@1.0.0#hash');

        // Same principal & session with reduced scopes must be rejected
        const reducedCall = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${reducedToken}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'getTemplate', arguments: { templateId: '1' } },
            });
        expect(reducedCall.status).toBe(200);
        expect(reducedCall.text).toContain('INSUFFICIENT_SCOPE');
    });

    test.each([
        ['apap://templates resource', { method: 'resources/read', params: { uri: 'apap://templates' } }, []],
        ['apap://templates{?limit,offset} resource', { method: 'resources/read', params: { uri: 'apap://templates?limit=1&offset=0' } }, []],
        ['apap://templates/{templateId} resource', { method: 'resources/read', params: { uri: 'apap://templates/1' } }, []],
        ['apap://agreements resource', { method: 'resources/read', params: { uri: 'apap://agreements' } }, []],
        ['apap://agreements{?limit,offset} resource', { method: 'resources/read', params: { uri: 'apap://agreements?limit=1&offset=0' } }, []],
        ['apap://agreements/{agreementId} resource', { method: 'resources/read', params: { uri: 'apap://agreements/1' } }, []],
        ['resources/list (missing agreements:read)', { method: 'resources/list', params: {} }, ['apap:templates:read']],
        ['resources/list (missing templates:read)', { method: 'resources/list', params: {} }, ['apap:agreements:read']],
        ['getTemplate tool', { method: 'tools/call', params: { name: 'getTemplate', arguments: { templateId: '1' } } }, []],
        ['getAgreement tool', { method: 'tools/call', params: { name: 'getAgreement', arguments: { agreementId: '1' } } }, []],
        ['convert-agreement-to-format tool', { method: 'tools/call', params: { name: 'convert-agreement-to-format', arguments: { agreementId: '1', format: 'markdown' } } }, []],
        ['trigger-agreement tool', { method: 'tools/call', params: { name: 'trigger-agreement', arguments: { agreementId: '1', payload: { $class: 'org.example.Req' } } } }, []],
    ])('rejects reduced-scope request on existing session for %s', async (_label, rpcRequest, reducedScopes) => {
        const adapter = new JwtAdapter({
            secret: TEST_SECRET,
            issuer: TEST_ISSUER,
            audience: TEST_AUDIENCE,
        });
        const app = createTestApp({ adapter, rejectUnauthenticated: true });

        const broadToken = await signJwt({
            sub: 'all-sites-agent',
            orgId: 'org-1',
            scopes: ['apap:templates:read', 'apap:agreements:read', 'apap:trigger:invoke'],
        });
        const reducedToken = await signJwt({
            sub: 'all-sites-agent',
            orgId: 'org-1',
            scopes: reducedScopes,
        });

        const initRes = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${broadToken}`)
            .set('Accept', 'application/json, text/event-stream')
            .send(INITIALIZE_BODY);
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers['mcp-session-id'];

        const res = await request(app)
            .post('/mcp')
            .set('Authorization', `Bearer ${reducedToken}`)
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({ jsonrpc: '2.0', id: 2, ...rpcRequest });

        expect(res.status).toBe(200);
        expect(res.text).toContain('INSUFFICIENT_SCOPE');
    });
});
