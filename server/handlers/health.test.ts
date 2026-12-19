import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import healthRouter, { createHealthRouter } from './health';

function buildApp(db?: unknown, router: express.Router = healthRouter) {
    const app = express();
    app.use((_req, res, next) => {
        if (db !== undefined) {
            res.locals.db = db;
        }
        next();
    });
    app.use('/', router);
    return app;
}

describe('health endpoints', () => {
    beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('GET /health', () => {
        it('returns 200 ok with no-store caching when healthy', async () => {
            const db = { execute: jest.fn<any>().mockResolvedValue([{ '?column?': 1 }]) };
            const res = await request(buildApp(db)).get('/health');

            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toMatch(/application\/json/);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(res.body).toEqual({ status: 'ok' });
            expect(db.execute).not.toHaveBeenCalled();
        });

        it('still returns 200 ok when database is missing (liveness is DB-independent)', async () => {
            const res = await request(buildApp(undefined)).get('/health');

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ status: 'ok' });
        });
    });

    describe('GET /health/ready', () => {
        it('returns 200 connected and executes SELECT 1 when PostgreSQL responds', async () => {
            const dialect = new PgDialect();
            const db = { execute: jest.fn<any>().mockResolvedValue([{ '?column?': 1 }]) };
            const res = await request(buildApp(db)).get('/health/ready');

            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toMatch(/application\/json/);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(res.body).toEqual({ status: 'ok', database: 'connected' });
            expect(db.execute).toHaveBeenCalledTimes(1);

            const compiled = dialect.sqlToQuery(db.execute.mock.calls[0][0] as any);
            expect(compiled.sql).toBe('SELECT 1');
        });

        it('returns 503 disconnected without leaking driver errors when query rejects', async () => {
            const db = {
                execute: jest.fn<any>().mockRejectedValue(
                    new Error('connect ECONNREFUSED postgres://user:supersecret@db:5432/apap'),
                ),
            };
            const res = await request(buildApp(db)).get('/health/ready');

            expect(res.status).toBe(503);
            expect(res.headers['cache-control']).toBe('no-store');
            expect(res.body).toEqual({ status: 'error', database: 'disconnected' });
            expect(JSON.stringify(res.body)).not.toContain('supersecret');
            expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
        });

        it('returns 503 disconnected when db.execute throws synchronously', async () => {
            const db = {
                execute: jest.fn<any>().mockImplementation(() => {
                    throw new Error('pool closed');
                }),
            };
            const res = await request(buildApp(db)).get('/health/ready');

            expect(res.status).toBe(503);
            expect(res.body).toEqual({ status: 'error', database: 'disconnected' });
        });

        it('returns 503 disconnected when res.locals.db is missing or invalid', async () => {
            const missingRes = await request(buildApp(undefined)).get('/health/ready');
            expect(missingRes.status).toBe(503);
            expect(missingRes.body).toEqual({ status: 'error', database: 'disconnected' });

            const invalidRes = await request(buildApp({ notExecute: true })).get('/health/ready');
            expect(invalidRes.status).toBe(503);
            expect(invalidRes.body).toEqual({ status: 'error', database: 'disconnected' });
        });

        it('returns 503 disconnected when the database probe times out', async () => {
            let rejectSlowQuery!: (err: Error) => void;
            const db = {
                execute: jest.fn<any>().mockImplementation(
                    () => new Promise((_resolve, reject) => {
                        rejectSlowQuery = reject;
                    }),
                ),
            };
            const router = createHealthRouter(25);
            const res = await request(buildApp(db, router)).get('/health/ready');

            expect(res.status).toBe(503);
            expect(res.body).toEqual({ status: 'error', database: 'disconnected' });

            // Trigger late rejection after timeout won the race to verify no unhandled rejection occurs.
            rejectSlowQuery(new Error('late socket error'));
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    });
});
