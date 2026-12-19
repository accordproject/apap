import type { NextFunction, Request, Response } from 'express';
import {
    authenticatedUserBuilder,
    createA2AAuthMiddleware,
    createMcpAuthMiddleware,
    type AuthenticatedA2ARequest,
} from './middleware';
import {
    A2AAuthError,
    AuthenticatedPrincipal,
    DevelopmentPrincipal,
    type AuthAdapter,
} from './types';

function createMockResponse() {
    const res = {
        statusCode: 200,
        headers: new Map<string, string>(),
        body: undefined as unknown,
        setHeader(name: string, value: string) {
            res.headers.set(name, value);
            return res;
        },
        status(code: number) {
            res.statusCode = code;
            return res;
        },
        json(payload: unknown) {
            res.body = payload;
            return res;
        },
    };
    return res;
}

function createAdapter(authenticate: AuthAdapter['authenticate']): AuthAdapter {
    return {
        name: 'test-adapter',
        authenticate,
        describeScheme: () => undefined,
    };
}

describe('createA2AAuthMiddleware', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test('attaches authenticated principal to req.a2aPrincipal and calls next', async () => {
        const principal = new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], ['apap:templates:read'], {});
        const adapter = createAdapter(async () => principal);
        const middleware = createA2AAuthMiddleware(adapter);
        const req = { headers: { authorization: 'Bearer valid' } } as AuthenticatedA2ARequest;
        const res = createMockResponse();
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(req.a2aPrincipal).toBe(principal);
        expect(next).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(200);
        expect(res.headers.has('WWW-Authenticate')).toBe(false);
    });

    test('allows unauthenticated DevelopmentPrincipal when rejectUnauthenticated is false', async () => {
        const principal = new DevelopmentPrincipal();
        const adapter = createAdapter(async () => principal);
        const middleware = createA2AAuthMiddleware(adapter);
        const req = { headers: {} } as AuthenticatedA2ARequest;
        const res = createMockResponse();
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(req.a2aPrincipal).toBe(principal);
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('rejects unauthenticated principal with 401 when rejectUnauthenticated is true', async () => {
        const adapter = createAdapter(async () => new DevelopmentPrincipal());
        const middleware = createA2AAuthMiddleware(adapter, { rejectUnauthenticated: true });
        const req = { headers: {} } as AuthenticatedA2ARequest;
        const res = createMockResponse();
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(next).not.toHaveBeenCalled();
        expect(req.a2aPrincipal).toBeUndefined();
        expect(res.statusCode).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="apap-a2a", error="invalid_token"');
        expect(res.body).toEqual({
            error: {
                code: 'UNAUTHENTICATED_PRINCIPAL',
                message: 'An unauthenticated principal is not accepted by this deployment.',
            },
        });
        expect(warnSpy).toHaveBeenCalledWith({
            event: 'a2a_auth_failed',
            code: 'UNAUTHENTICATED_PRINCIPAL',
        });
    });

    test('preserves A2AAuthError code and message on 401 responses', async () => {
        const adapter = createAdapter(async () => {
            throw new A2AAuthError('TOKEN_EXPIRED', 'Token has expired.');
        });
        const middleware = createA2AAuthMiddleware(adapter);
        const req = { headers: {} } as AuthenticatedA2ARequest;
        const res = createMockResponse();
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="apap-a2a", error="invalid_token"');
        expect(res.body).toEqual({
            error: {
                code: 'TOKEN_EXPIRED',
                message: 'Token has expired.',
            },
        });
    });

    test('masks non-A2AAuthError failures as AUTHENTICATION_FAILED', async () => {
        const adapter = createAdapter(async () => {
            throw new Error('internal jwks key store secret');
        });
        const middleware = createA2AAuthMiddleware(adapter);
        const req = { headers: {} } as AuthenticatedA2ARequest;
        const res = createMockResponse();
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(401);
        expect(res.body).toEqual({
            error: {
                code: 'AUTHENTICATION_FAILED',
                message: 'Authentication failed.',
            },
        });
        expect(JSON.stringify(res.body)).not.toContain('internal jwks key store secret');
        expect(warnSpy).toHaveBeenCalledWith({
            event: 'a2a_auth_failed',
            code: 'AUTHENTICATION_FAILED',
        });
    });

    test('keeps WWW-Authenticate header static regardless of custom A2AAuthError code', async () => {
        const adapter = createAdapter(async () => {
            throw new A2AAuthError('BAD"\r\nX-Injected: true', 'Rejected.');
        });
        const middleware = createA2AAuthMiddleware(adapter);
        const req = { headers: {} } as AuthenticatedA2ARequest;
        const res = createMockResponse();
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(res.statusCode).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="apap-a2a", error="invalid_token"');
    });
});

describe('authenticatedUserBuilder', () => {
    test('returns req.a2aPrincipal when present', async () => {
        const principal = new AuthenticatedPrincipal('agent-1', undefined, [], [], {});
        const req = { a2aPrincipal: principal } as unknown as Request;

        await expect(authenticatedUserBuilder(req)).resolves.toBe(principal);
    });

    test('throws AUTH_CONTEXT_MISSING when req.a2aPrincipal is absent', async () => {
        const req = {} as Request;

        await expect(authenticatedUserBuilder(req)).rejects.toMatchObject({
            name: 'A2AAuthError',
            code: 'AUTH_CONTEXT_MISSING',
            message: 'Authentication context is missing.',
        });
    });
});

describe('createMcpAuthMiddleware', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    test('attaches req.mcpPrincipal and updates res.locals.policyContext when db is present', async () => {
        const principal = new AuthenticatedPrincipal('mcp-agent', 'org-1', ['agent'], ['apap:templates:read'], {});
        const adapter = createAdapter(async () => principal);
        const middleware = createMcpAuthMiddleware(adapter);
        const mockDb = { select: jest.fn() } as any;
        const req = { headers: { authorization: 'Bearer valid' } } as AuthenticatedA2ARequest;
        const res = Object.assign(createMockResponse(), { locals: { db: mockDb } as Record<string, any> });
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(req.mcpPrincipal).toBe(principal);
        expect(res.locals.policyContext).toEqual({ db: mockDb, principal });
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('rejects unauthenticated principal with 401 and apap-mcp realm when rejectUnauthenticated is true', async () => {
        const adapter = createAdapter(async () => new DevelopmentPrincipal());
        const middleware = createMcpAuthMiddleware(adapter, { rejectUnauthenticated: true });
        const req = { headers: {} } as AuthenticatedA2ARequest;
        const res = Object.assign(createMockResponse(), { locals: {} as Record<string, any> });
        const next = jest.fn() as unknown as NextFunction;

        await middleware(req, res as unknown as Response, next);

        expect(next).not.toHaveBeenCalled();
        expect(req.mcpPrincipal).toBeUndefined();
        expect(res.statusCode).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe('Bearer realm="apap-mcp", error="invalid_token"');
        expect(res.body).toEqual({
            error: {
                code: 'UNAUTHENTICATED_PRINCIPAL',
                message: 'An unauthenticated principal is not accepted by this deployment.',
            },
        });
        expect(warnSpy).toHaveBeenCalledWith({
            event: 'mcp_auth_failed',
            code: 'UNAUTHENTICATED_PRINCIPAL',
        });
    });
});

