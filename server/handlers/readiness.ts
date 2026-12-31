
import { RequestHandler } from 'express';

/**
 * Creates a readiness handler using the supplied database health check.
 * Database errors are intentionally not exposed to API callers.
 */
export function createReadinessHandler(
    checkDatabase: () => Promise<unknown>,
): RequestHandler {
    return async (_req, res) => {
        try {
            await checkDatabase();
            res.status(200).json({ status: 'ready' });
        } catch {
            res.status(503).json({ status: 'not_ready' });
        }
    };
}
