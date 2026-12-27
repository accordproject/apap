import { Request, Response, NextFunction } from 'express';
import { InvalidPayloadError, ServiceError } from '../services/errors';
import { isCharacterNotInRepertoire, isUniqueViolation } from '../db/errors';

/**
 * Returns the message of an unknown caught value. It can contain internal
 * details, such as a failed SQL query with its parameters, so it is only sent
 * to the client for 4xx errors.
 */
function toMessage(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === 'string') return err;
    return 'An unexpected error occurred';
}

/**
 * Global Express error handling middleware.
 * Replaces the 20+ duplicate try/catch -> res.status(500) 
 * patterns across agreements.ts, crud.ts, and mcp.ts.
 * 
 * Usage: app.use(globalErrorHandler) after all routes.
 * 
 * @param err - The error passed via next(err)
 * @param req - Express Request
 * @param res - Express Response
 * @param next - Express NextFunction (required for Express to 
 *               recognize this as error middleware)
 */
export function globalErrorHandler(
    err: unknown,
    req: Request,
    res: Response,
    next: NextFunction
): void {
    // Domain errors keep their own status/body, even when they carry a DB cause.
    const uniqueViolation = !(err instanceof ServiceError) && isUniqueViolation(err);
    // Postgres text cannot hold NUL (U+0000), so a value with one fails the query
    // with SQLSTATE 22021. Only client input can carry one, so it is a 400.
    const nulCharacter = !(err instanceof ServiceError) && isCharacterNotInRepertoire(err);
    // Log structured error internally — never expose 
    // stack traces to client
    console.error({
        type: 'unhandled_error',
        method: req.method,
        path: req.path,
        message: uniqueViolation ? 'Unique constraint violation'
            : nulCharacter ? 'NUL character in a text value' : toMessage(err),
        // Only log stack in development
        ...(process.env.NODE_ENV === 'development' && !uniqueViolation && !nulCharacter && {
            stack: err instanceof Error ? err.stack : undefined
        })
    });

    if (res.headersSent) {
        return next(err);
    }

    // Handle Postgres unique constraint violation
    if (uniqueViolation) {
        res.status(409).json({
            error: 'Conflict',
            details: 'A resource with this unique identifier already exists.'
        });
        return;
    }

    if (nulCharacter) {
        const error = new InvalidPayloadError('Text values must not contain NUL (U+0000) characters');
        res.status(error.statusCode).json(error.toJSON());
        return;
    }

    if (err instanceof ServiceError) {
        res.status(err.statusCode).json(err.toJSON());
        return;
    }

    // Handle Express middleware errors (like malformed JSON)
    const rawStatus = (typeof err === 'object' && err !== null && 'status' in err)
        ? (err as { status?: unknown }).status
        : undefined;
    const statusCode = (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599)
        ? rawStatus
        : 500;

    // Anything else is unexpected: the details stay in the log above.
    res.status(statusCode).json({
        error: statusCode >= 400 && statusCode < 500 ? toMessage(err) : 'Internal server error'
    });
}

/**
 * Wraps an async Express route handler to automatically 
 * forward any thrown errors to next(err), so they reach
 * globalErrorHandler without needing try/catch in every route.
 * 
 * @param fn - The async route handler to wrap
 * @returns A wrapped handler that calls next(err) on failure
 * 
 * @example
 * router.get('/:id', asyncHandler(async (req, res) => {
 *     const item = await db.find(req.params.id);
 *     res.json(item);
 * }));
 */
export function asyncHandler(
    fn: (req: Request, res: Response, next: NextFunction) 
        => Promise<unknown>
) {
    return (req: Request, res: Response, next: NextFunction) => {
        Promise.resolve().then(() => fn(req, res, next)).catch((error) => {
            // Express treats falsy values and special strings as routing control flow.
            next(!error || error === 'route' || error === 'router' ? new Error('Unexpected error') : error);
        });
    };
}
