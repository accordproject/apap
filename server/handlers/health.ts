/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import express, { Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import type { Database } from '../db/client';

export const DEFAULT_READY_TIMEOUT_MS = 2000;

/**
 * Probes PostgreSQL connectivity with `SELECT 1`, bounded by `timeoutMs` so a
 * stalled database connection cannot hang readiness checks indefinitely.
 */
async function checkDatabaseReadiness(db: unknown, timeoutMs: number): Promise<boolean> {
    if (!db || typeof (db as Partial<Database>).execute !== 'function') {
        return false;
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        const probePromise = Promise.resolve((db as Database).execute(sql`SELECT 1`));
        // Prevent a late rejection after timeout wins the race from triggering an unhandled rejection.
        probePromise.catch(() => {});

        const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error('Database readiness probe timed out'));
            }, timeoutMs);
            timeoutId.unref?.();
        });

        await Promise.race([probePromise, timeoutPromise]);
        return true;
    } catch (err) {
        console.error({
            type: 'health_readiness_failed',
            error: err instanceof Error ? err.message : String(err),
        });
        return false;
    } finally {
        if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
        }
    }
}

/**
 * Creates the HTTP health router exposing:
 * - `GET /health`: fast process liveness probe
 * - `GET /health/ready`: database connectivity readiness probe
 */
export function createHealthRouter(timeoutMs: number = DEFAULT_READY_TIMEOUT_MS): express.Router {
    const router = express.Router();

    router.get('/health', (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({ status: 'ok' });
    });

    router.get('/health/ready', async (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        const ready = await checkDatabaseReadiness(res.locals.db, timeoutMs);
        if (!ready) {
            res.status(503).json({ status: 'error', database: 'disconnected' });
            return;
        }
        res.status(200).json({ status: 'ok', database: 'connected' });
    });

    return router;
}

export default createHealthRouter();
