import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { UserBuilder } from '@a2a-js/sdk/server/express';
import type { AuthAdapter, Principal } from './types';
import { A2AAuthError } from './types';
import { createPolicyContext } from '../services/policy';

export interface AuthenticatedA2ARequest extends Request {
    a2aPrincipal?: Principal;
    mcpPrincipal?: Principal;
}

export interface A2AAuthMiddlewareOptions {
    /**
     * Second lock on the "every authorization is bypassed" path. config.ts
     * already refuses AUTH_ADAPTER=none outside development/test; this rejects
     * an unauthenticated principal at the transport even if some other adapter
     * returns one. REST keeps its own legacy behaviour until its routes migrate.
     */
    readonly rejectUnauthenticated?: boolean;
}

interface AuthMiddlewareConfig extends A2AAuthMiddlewareOptions {
    readonly realm: string;
    readonly logEvent: string;
    readonly onAuthenticated: (req: AuthenticatedA2ARequest, res: Response, principal: Principal) => void;
}

function createAuthMiddleware(
    adapter: AuthAdapter,
    config: AuthMiddlewareConfig,
): RequestHandler {
    return async (req: AuthenticatedA2ARequest, res: Response, next: NextFunction): Promise<void> => {
        try {
            const principal = await adapter.authenticate(req.headers);
            if (config.rejectUnauthenticated && principal.isAuthenticated !== true) {
                throw new A2AAuthError(
                    'UNAUTHENTICATED_PRINCIPAL',
                    'An unauthenticated principal is not accepted by this deployment.',
                );
            }
            config.onAuthenticated(req, res, principal);
            next();
        } catch (error) {
            const authError = error instanceof A2AAuthError
                ? error
                : new A2AAuthError('AUTHENTICATION_FAILED', 'Authentication failed.');
            console.warn({ event: config.logEvent, code: authError.code });
            // Keep this value static: custom adapters control their error code,
            // which must never become an HTTP response-header injection seam.
            res.setHeader('WWW-Authenticate', `Bearer realm="${config.realm}", error="invalid_token"`);
            res.status(401).json({ error: { code: authError.code, message: authError.message } });
        }
    };
}

export function createA2AAuthMiddleware(
    adapter: AuthAdapter,
    options: A2AAuthMiddlewareOptions = {},
): RequestHandler {
    return createAuthMiddleware(adapter, {
        ...options,
        realm: 'apap-a2a',
        logEvent: 'a2a_auth_failed',
        onAuthenticated: (req, _res, principal) => {
            req.a2aPrincipal = principal;
        },
    });
}

export function createMcpAuthMiddleware(
    adapter: AuthAdapter,
    options: A2AAuthMiddlewareOptions = {},
): RequestHandler {
    return createAuthMiddleware(adapter, {
        ...options,
        realm: 'apap-mcp',
        logEvent: 'mcp_auth_failed',
        onAuthenticated: (req, res, principal) => {
            req.mcpPrincipal = principal;
            if (res.locals?.db) {
                res.locals.policyContext = createPolicyContext(res.locals.db, principal);
            }
        },
    });
}

export const authenticatedUserBuilder: UserBuilder = async (req: Request) => {
    const principal = (req as AuthenticatedA2ARequest).a2aPrincipal;
    if (!principal) {
        throw new A2AAuthError('AUTH_CONTEXT_MISSING', 'Authentication context is missing.');
    }
    return principal;
};
