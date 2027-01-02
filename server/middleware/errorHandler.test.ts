import express from 'express';
import request from 'supertest';
import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { pgTable, serial, text } from 'drizzle-orm/pg-core';
import { asyncHandler, globalErrorHandler } from './errorHandler';
import { DuplicateResourceError, ServiceError, TemplateDuplicateError } from '../services/errors';

describe('asyncHandler', () => {
    it.each([null, undefined, false, 0, '', 'route', 'router'])('converts rejected %p into an Error', async (value) => {
        const next = jest.fn();
        asyncHandler(() => Promise.reject(value))({} as any, {} as any, next);
        await new Promise((resolve) => setImmediate(resolve));
        expect(next).toHaveBeenCalledTimes(1);
        expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    });

    it.each(['synchronous throw', 'rejected promise'])('forwards the original Error on %s', async (kind) => {
        const error = new Error('original');
        const next = jest.fn();
        asyncHandler(() => { if (kind === 'synchronous throw') throw error; return Promise.reject(error); })({} as any, {} as any, next);
        await new Promise((resolve) => setImmediate(resolve));
        expect(next).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledWith(error);
    });

    it('forwards non-Error objects unchanged', async () => {
        const error = { code: '23505' };
        const next = jest.fn();
        asyncHandler(() => Promise.reject(error))({} as any, {} as any, next);
        await new Promise((resolve) => setImmediate(resolve));
        expect(next).toHaveBeenCalledWith(error);
    });
});

describe('globalErrorHandler', () => {
    const query = 'insert into private_table';
    const parameter = 'private-bound-value';
    let log: jest.SpyInstance;
    const originalEnv = process.env.NODE_ENV;

    beforeEach(() => {
        log = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        log.mockRestore();
        if (originalEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalEnv;
    });

    function appFor(error: unknown) {
        const app = express();
        app.get('/', (_req, _res, next) => next(error));
        app.use(globalErrorHandler);
        return app;
    }

    it.each(['production', 'development'])('maps real Drizzle wrapping to 409 without SQL/params in %s', async (env) => {
        process.env.NODE_ENV = env;
        const driverError = Object.assign(new Error('duplicate private_constraint'), { code: '23505' });
        const unsafe = jest.fn(() => ({ values: () => Promise.reject(driverError) }));
        // Keep Drizzle's execution/wrapping real; substitute only postgres-js I/O.
        const db = drizzle({ options: { parsers: {}, serializers: {} }, unsafe } as any);
        const table = pgTable('private_table', { id: serial().primaryKey(), value: text() });
        let failure: unknown;
        try {
            await db.insert(table).values({ value: parameter }).returning();
        } catch (error) {
            failure = error;
        }
        expect(unsafe).toHaveBeenCalled();
        expect(failure).toBeInstanceOf(DrizzleQueryError);
        expect((failure as DrizzleQueryError).cause).toBe(driverError);

        const response = await request(appFor(failure)).get('/');
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: 'Conflict', details: 'A resource with this unique identifier already exists.' });
        const output = JSON.stringify({ body: response.body, logs: log.mock.calls });
        for (const secret of ['private_table', parameter, 'private_constraint']) {
            expect(output).not.toContain(secret);
        }
    });

    // Postgres text cannot hold NUL (U+0000); a bound value with one fails the
    // query with SQLSTATE 22021. Only client input can carry one, so it is a 400.
    const nulBody = { error: { code: 'INVALID_PAYLOAD', message: 'Text values must not contain NUL (U+0000) characters' } };

    it.each(['production', 'development'])('maps real Drizzle wrapping of a NUL rejection to 400 without SQL/params in %s', async (env) => {
        process.env.NODE_ENV = env;
        const driverError = Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' });
        const unsafe = jest.fn(() => ({ values: () => Promise.reject(driverError) }));
        // Keep Drizzle's execution/wrapping real; substitute only postgres-js I/O.
        const db = drizzle({ options: { parsers: {}, serializers: {} }, unsafe } as any);
        const table = pgTable('private_table', { id: serial().primaryKey(), value: text() });
        let failure: unknown;
        try {
            await db.insert(table).values({ value: `${parameter}\u0000` }).returning();
        } catch (error) {
            failure = error;
        }
        expect(unsafe).toHaveBeenCalled();
        expect(failure).toBeInstanceOf(DrizzleQueryError);
        expect((failure as DrizzleQueryError).cause).toBe(driverError);

        const response = await request(appFor(failure)).get('/');
        expect(response.status).toBe(400);
        expect(response.body).toEqual(nulBody);
        const output = JSON.stringify({ body: response.body, logs: log.mock.calls });
        for (const secret of ['private_table', parameter]) {
            expect(output).not.toContain(secret);
        }
    });

    it('maps a raw driver NUL rejection to the same typed 400', async () => {
        const response = await request(appFor({ code: '22021' })).get('/');
        expect(response.status).toBe(400);
        expect(response.body).toEqual(nulBody);
    });

    it.each(['Template', 'SYNTHETIC_PRIVATE_TYPENAME_MARKER', '__proto__'])('ignores raw error typeName %s', async (typeName) => {
        const error = Object.assign(new Error('duplicate private_constraint'), { code: '23505', typeName });
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: 'Conflict', details: 'A resource with this unique identifier already exists.' });
        expect(JSON.stringify({ body: response.body, logs: log.mock.calls })).not.toContain('private_constraint');
    });

    it.each(['Agreement', 'Template', 'SharedModel'])('serializes a typed %s conflict', async (typeName) => {
        const cause = new DrizzleQueryError(query, [parameter], new Error('private_constraint'));
        const error = new DuplicateResourceError(typeName, cause);
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: { code: 'DUPLICATE_RESOURCE', message: `A resource with this unique identifier already exists for ${typeName}.`, details: { resourceType: typeName } } });
        expect(error.cause).toBe(cause);
        expect(JSON.stringify({ body: response.body, error, logs: log.mock.calls })).not.toContain(parameter);
        expect(JSON.stringify({ body: response.body, error, logs: log.mock.calls })).not.toContain('private_constraint');
    });

    it.each([
        ['wrapped foreign-key violation', new DrizzleQueryError(query, [parameter], Object.assign(new Error('foreign key'), { code: '23503' }))],
        ['arbitrary nested unique code', Object.assign(new Error('unrelated'), { cause: { code: '23505' } })],
        ['unique code beyond the immediate driver cause', new DrizzleQueryError(query, [], Object.assign(new Error('nested'), { cause: { code: '23505' } }))],
        ['spoofed Drizzle error name', Object.assign(new Error('name alone is insufficient'), { name: 'DrizzleQueryError', cause: { code: '23505' } })],
        ['arbitrary nested NUL code', Object.assign(new Error('unrelated'), { cause: { code: '22021' } })],
        ['NUL code beyond the immediate driver cause', new DrizzleQueryError(query, [], Object.assign(new Error('nested'), { cause: { code: '22021' } }))],
        ['connection failure', Object.assign(new Error('connection lost'), { code: '08006' })],
    ] as const)('does not reinterpret unrelated failures: %s', async (_label, error) => {
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe(500);
        expect(response.body).toEqual({ error: 'Internal server error' });
    });

    it.each([
        ['an Error', new DrizzleQueryError(query, [parameter], new Error('invalid byte sequence'))],
        ['an Error with a 5xx status', Object.assign(new Error(`${query} ${parameter}`), { status: 503 })],
        ['a string', `${query} ${parameter}`],
    ])('hides the message of %s from the client but logs it', async (_label, error) => {
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe((error as any).status ?? 500);
        expect(response.body).toEqual({ error: 'Internal server error' });
        expect(JSON.stringify(log.mock.calls)).toContain(query);
        expect(JSON.stringify(log.mock.calls)).toContain(parameter);
    });

    it.each([
        ['ServiceError with a nested unique code', Object.assign(new ServiceError('DOMAIN_ERROR', 422, 'domain message'), { cause: { code: '23505' } })],
        ['ServiceError whose own code is 23505', new ServiceError('23505', 418, 'domain code takes precedence')],
        ['ServiceError whose own code is 22021', new ServiceError('22021', 418, 'domain code takes precedence')],
        ['TemplateDuplicateError', new TemplateDuplicateError('urn:template:duplicate')],
    ] as const)('preserves typed error status and payload: %s', async (_label, error) => {
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe(error.statusCode);
        expect(response.body).toEqual(error.toJSON());
    });

    it.each([400, 404, 503])('preserves valid Express middleware error status code %p', async (status) => {
        const error = Object.assign(new Error('middleware error'), { status });
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe(status);
        expect(response.body).toEqual({ error: status < 500 ? 'middleware error' : 'Internal server error' });
    });

    it.each([NaN, 999, 400.5, 0, -1, 200, 302])('falls back to 500 for invalid or non-error status code %p', async (status) => {
        const error = Object.assign(new Error('bad status'), { status });
        const response = await request(appFor(error)).get('/');
        expect(response.status).toBe(500);
        expect(response.body).toEqual({ error: 'Internal server error' });
    });

    it.each(['23505', '22021'])('forwards the original %s failure when headers have already been sent', (code) => {
        const error = new DrizzleQueryError(query, [parameter], Object.assign(new Error('driver failure'), { code }));
        const next = jest.fn();
        globalErrorHandler(error, { method: 'GET', path: '/' } as any, { headersSent: true } as any, next);
        expect(next).toHaveBeenCalledWith(error);
        expect(JSON.stringify(log.mock.calls)).not.toContain(parameter);
    });
});
