import type { Request } from 'express';
import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import templatesRouter from './templates';
import agreementsRouter from './agreements';
import sharedModelsRouter from './sharedmodels';
import * as db from './templatebuilder';
import * as validationModule from './concertovalidation';
import { buildCrudRouter, parseQueryParams, pathIdentifierCondition } from './crud';
import { Template as RealTemplate, TemplateInsertSchema } from '../db/schema';
import { globalErrorHandler } from '../middleware/errorHandler';
import { DuplicateResourceError, ServiceError } from '../services/errors';
import { DrizzleQueryError } from 'drizzle-orm';

jest.mock('../db/schema', () => {
    const actual = jest.requireActual('../db/schema') as typeof import('../db/schema');
    return {
        ...actual,
        TemplateInsertSchema: {
            safeParse: jest.fn(),
        },
    };
});
jest.mock('./templatebuilder');
jest.mock('./concertovalidation', () => {
    return {
        concertoValidation: jest.fn()
    };
});

// ponytail: cast to any due to zod v3 -> v4 upgrade depth-instantiation
// issue with drizzle-zod. Runtime unaffected.
const mockedSchema = TemplateInsertSchema as any;

const validTemplateBody = {
    uri: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
    author: 'Accord Project',
    displayName: 'Late Delivery And Penalty',
    version: '0.1.0',
    description: 'A template for late delivery',
    license: 'Apache-2.0',
    keywords: [] as string[],
    logo: ''
};

describe('PUT /:id validation', () => {
    let app: express.Application;

    beforeEach(() => {
        jest.clearAllMocks();
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            const db: any = {
                insert: jest.fn().mockReturnThis(),
                values: jest.fn().mockReturnThis(),
                returning: jest.fn<any>().mockResolvedValue([{ id: 1 }]),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                // Templates now wire a `guardUpdate` hook (content is
                // immutable once created — see templateService.ts), which
                // PUT /:id runs a select().from().for('update').limit(1)
                // pre-check, inside db.transaction(cb), before validating the
                // write. select/from/for/limit resolve to this same mock
                // object (no `.length`), so `existingRows.length > 0` is
                // false and the guard is skipped — these tests exercise body
                // validation, not the immutability guard, which has its own
                // coverage in templateService.test.ts and templates.test.ts.
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
            };
            db.transaction = jest.fn((cb: any) => cb(db));
            res.locals.db = db;
            next();
        });
        app.use('/templates', templatesRouter);
    });

    it('rejects invalid PUT body with 400 when schema validation fails', async () => {
        (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({ 
            success: false, 
            error: { errors: [{ message: 'Invalid body' }] } 
        });
        const res = await request(app)
            .put('/templates/1')
            .send({ invalid: 'data' });
        expect(res.status).toBe(400);
    });

    it('PUT and POST apply identical schema validation', async () => {
        (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({ 
            success: false, 
            error: { errors: [{ message: 'Invalid body' }] } 
        });
        const invalidBody = { bad: 'payload' };

        const postRes = await request(app)
            .post('/templates')
            .send(invalidBody);

        const putRes = await request(app)
            .put('/templates/1')
            .send(invalidBody);

        expect(postRes.status).toBe(putRes.status);
    });

    it('accepts valid PUT body and updates resource', async () => {
        (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({ 
            success: true, 
            data: validTemplateBody 
        });
        const valModule = require('./concertovalidation');
        valModule.concertoValidation.mockResolvedValueOnce({ 
            success: true, 
            data: validTemplateBody 
        });
        jest.spyOn(db, 'templateFromDatabase').mockResolvedValueOnce({} as any);

        const res = await request(app)
            .put('/templates/1')
            .send(validTemplateBody);
        expect(res.status).toBe(200);
    });

    it('rejects PUT body that fails custom Concerto validation', async () => {
        (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({ 
            success: true, 
            data: validTemplateBody 
        });
        const valModule = require('./concertovalidation');
        valModule.concertoValidation.mockResolvedValueOnce({ 
            success: false, 
            error: { errors: [{ message: 'Concerto validation failed' }] } 
        });

        const res = await request(app)
            .put('/templates/1')
            .send({ ...validTemplateBody, model: 'invalid-model' });
        expect(res.status).toBe(400);
    });

    it('rejects empty PUT body with 400', async () => {
        const res = await request(app)
            .put('/templates/1')
            .send({});
        expect(res.status).toBe(400);
        expect(res.body.details[0].message).toMatch(/empty/i);
    });

    it('runs custom validation for POST and PUT when no schema is configured', async () => {
        // Build a dedicated app with a router that has ONLY custom validation
        // no schema key — this proves custom runs independently
        const customApp = express();
        customApp.use(express.json());
        const insert = jest.fn().mockReturnThis();
        customApp.use((req, res, next) => {
            res.locals.db = {
                insert,
                values: jest.fn().mockReturnThis(),
                returning: jest.fn<any>().mockResolvedValue([{ id: 1 }]),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
            };
            next();
        });

        const valModule = require('./concertovalidation');
        valModule.concertoValidation
            .mockResolvedValueOnce({
                success: false,
                error: { errors: [{ message: 'Custom validation failed' }] }
            })
            .mockResolvedValueOnce({
                success: false,
                error: { errors: [{ message: 'Custom validation failed' }] }
            });

        // `DbTemplate` is not a named export from db/schema. It's a local alias in
        // agreements.ts (`import { Template as DbTemplate }`). Re-aliasing here keeps
        // the reader-facing name consistent with agreements.ts while pulling the real
        // export. The previous direct `DbTemplate` import resolved to `undefined` and
        // the tests only passed because the custom-validation short-circuit returned
        // before any code touched `table`. The :id middleware added for #162 accesses
        // `table.id.columnType` up-front, so a real schema object is required now.
        const { buildCrudRouter } = require('./crud');
        const { Template: DbTemplate } = require('../db/schema');

        const testRouter = buildCrudRouter({
            table: DbTemplate,
            validateBody: {
                // no schema — only custom
                custom: (body: any) => valModule.concertoValidation('Template', body)
            }
        });

        customApp.use('/test', testRouter);

        const postResponse = await request(customApp)
            .post('/test')
            .send(validTemplateBody);
        const putResponse = await request(customApp)
            .put('/test/1')
            .send(validTemplateBody);

        expect(postResponse.status).toBe(400);
        expect(postResponse.body.details[0].message).toBe('Custom validation failed');
        expect(putResponse.status).toBe(400);
        expect(putResponse.body.details[0].message).toBe('Custom validation failed');
        expect(insert).not.toHaveBeenCalled();
    });
});

describe('DELETE /:id', () => {
    let app: express.Application;

    beforeEach(() => {
        jest.clearAllMocks();
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            const db: any = {
                delete: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                returning: jest.fn<any>().mockResolvedValue([{ id: 1 }]),
                insert: jest.fn().mockReturnThis(),
                values: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
            };
            // templates.ts wires a real guardDelete, so DELETE now runs inside
            // db.transaction(cb) — hand the callback this same mock.
            db.transaction = jest.fn((cb: any) => cb(db));
            res.locals.db = db;
            next();
        });
        app.use('/templates', templatesRouter);
    });

    it('returns 404 when resource does not exist', async () => {
        // Build app with DB returning empty array for delete
        const notFoundApp = express();
        notFoundApp.use(express.json());
        notFoundApp.use((req, res, next) => {
            const db: any = {
                delete: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                returning: jest.fn<any>().mockResolvedValue([]),
                insert: jest.fn().mockReturnThis(),
                values: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
            };
            db.transaction = jest.fn((cb: any) => cb(db));
            res.locals.db = db;
            next();
        });
        notFoundApp.use('/templates', templatesRouter);
        notFoundApp.use(globalErrorHandler);

        const res = await request(notFoundApp)
            .delete('/templates/999');
        expect(res.status).toBe(404);
        expect(res.body).toEqual({
            error: { code: 'TEMPLATE_NOT_FOUND', message: 'Template not found: 999', details: { identifier: '999' } },
        });
    });

    it('returns 200 when resource exists and is deleted', async () => {
        const res = await request(app)
            .delete('/templates/1');
        expect(res.status).toBe(200);
    });
});

describe('typed 404s from single-resource routes', () => {
    // A /:id route that matches no row answers with the same typed error body as the
    // service routes, e.g. GET /agreements/:id/terms gives AGREEMENT_NOT_FOUND.
    function emptyApp(typeName: string) {
        const db: any = {
            select: jest.fn().mockReturnThis(), from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(), limit: jest.fn<any>().mockResolvedValue([]),
            update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(), returning: jest.fn<any>().mockResolvedValue([]),
        };
        db.transaction = jest.fn((cb: any) => cb(db));
        const app = express();
        app.use(express.json());
        app.use((_req, res, next) => { res.locals.db = db; next(); });
        app.use('/test', buildCrudRouter({ table: RealTemplate, typeName }));
        app.use(globalErrorHandler);
        return app;
    }

    const send = {
        get: (app: express.Application, id: string) => request(app).get(`/test/${id}`),
        put: (app: express.Application, id: string) => request(app).put(`/test/${id}`).send({ uri: 'urn:test' }),
        delete: (app: express.Application, id: string) => request(app).delete(`/test/${id}`),
    };

    it.each([
        ['Agreement', 'AGREEMENT_NOT_FOUND'],
        ['Template', 'TEMPLATE_NOT_FOUND'],
        ['SharedModel', 'SHARED_MODEL_NOT_FOUND'],
    ])('%s routes answer an unknown id with %s', async (typeName, code) => {
        for (const method of ['get', 'put', 'delete'] as const) {
            const res = await send[method](emptyApp(typeName), '999');
            expect(res.status).toBe(404);
            expect(res.body).toEqual({
                error: { code, message: `${typeName} not found: 999`, details: { identifier: '999' } },
            });
        }
    });

    it('reports an unknown URI as the identifier the client sent', async () => {
        const uri = 'apap://agreements/404';
        const res = await request(emptyApp('Agreement')).get(`/test/${encodeURIComponent(uri)}`);
        expect(res.status).toBe(404);
        expect(res.body.error).toEqual({
            code: 'AGREEMENT_NOT_FOUND', message: `Agreement not found: ${uri}`, details: { identifier: uri },
        });
    });

    it('uses a generic NOT_FOUND for other resource types', async () => {
        const res = await request(emptyApp('Widget')).get('/test/999');
        expect(res.status).toBe(404);
        expect(res.body).toEqual({
            error: { code: 'NOT_FOUND', message: 'Widget not found: 999', details: { identifier: '999' } },
        });
    });
});

describe('unique-violation compatibility', () => {
    let log: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        log = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => log.mockRestore());

    function failingApp(error: unknown, typeName = 'Template') {
        const db: any = {
            insert: jest.fn().mockReturnThis(), values: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(), returning: jest.fn<any>().mockRejectedValue(error),
        };
        const forwarded = jest.fn();
        const app = express();
        app.use(express.json());
        app.use((_req, res, next) => { res.locals.db = db; next(); });
        app.use('/test', buildCrudRouter({ table: require('../db/schema').Template, typeName }));
        app.use((err: unknown, _req: express.Request, _res: express.Response, next: express.NextFunction) => {
            forwarded(err);
            next(err);
        });
        app.use(globalErrorHandler);
        return { app, forwarded };
    }

    it.each(['post', 'put'] as const)('%s retains the cause for bare and wrapped duplicates', async (method) => {
        const driverError = Object.assign(new Error('private_constraint'), { code: '23505', typeName: 'private_injected_type' });
        for (const failure of [driverError, new DrizzleQueryError('private SQL', ['private parameter'], driverError)]) {
            const { app, forwarded } = failingApp(failure);
            const response = await request(app)[method](method === 'post' ? '/test' : '/test/1').send({ uri: 'urn:test' });
            expect(response.status).toBe(409);
            expect(response.body).toEqual({ error: { code: 'DUPLICATE_RESOURCE', message: 'A resource with this unique identifier already exists for Template.', details: { resourceType: 'Template' } } });
            expect(forwarded.mock.calls[0][0]).toBeInstanceOf(DuplicateResourceError);
            expect((forwarded.mock.calls[0][0] as { cause: unknown }).cause).toBe(failure);
            expect(JSON.stringify({ response: response.body, logs: log.mock.calls })).not.toContain('private');
        }
    });

    it.each(['Agreement', 'Template', 'SharedModel'])('uses the router-configured %s type', async (typeName) => {
        const failure = Object.assign(new Error('private constraint'), { code: '23505', typeName: 'untrusted' });
        const { app } = failingApp(failure, typeName);
        const response = await request(app).post('/test').send({ uri: 'urn:test' });
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: { code: 'DUPLICATE_RESOURCE', message: `A resource with this unique identifier already exists for ${typeName}.`, details: { resourceType: typeName } } });
    });

    it.each(['post', 'put'] as const)('%s forwards unrelated failures and typed errors unchanged', async (method) => {
        for (const failure of [
            new DrizzleQueryError('query', [], Object.assign(new Error('foreign key'), { code: '23503' })),
            Object.assign(new Error('unrelated'), { cause: { code: '23505' } }),
            Object.assign(new ServiceError('DOMAIN_ERROR', 422, 'domain rejection'), { cause: { code: '23505' } }),
            new ServiceError('23505', 418, 'typed code'),
        ]) {
            const { app, forwarded } = failingApp(failure);
            const response = await request(app)[method](method === 'post' ? '/test' : '/test/1').send({ uri: 'urn:test' });
            expect(forwarded).toHaveBeenCalledWith(failure);
            expect(response.status).toBe(failure instanceof ServiceError ? failure.statusCode : 500);
            expect(response.body).toEqual(failure instanceof ServiceError ? failure.toJSON() : { error: failure.message });
        }
    });
});

describe('guardUpdate / guardDelete hooks (generic mechanism)', () => {
    // Exercises the crud.ts hook mechanism itself with synthetic guards,
    // independent of any specific resource's guard logic (Agreement's and
    // Template's own guard functions have their own coverage in
    // agreementService.test.ts / templateService.test.ts). A real array-
    // returning mock (not the shared beforeEach's mockReturnThis() chains)
    // is needed here so `existingRows.length > 0` actually reflects whether
    // a row was found, letting these tests distinguish "guard ran and threw"
    // from "guard was skipped".
    class TestGuardError extends ServiceError {
        constructor() {
            super('TEST_GUARD_REJECTED', 409, 'rejected by test guard');
            this.name = 'TestGuardError';
        }
    }

    function mockDbWithRow(row: any) {
        const db: any = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            for: jest.fn().mockReturnThis(),
            limit: jest.fn<any>().mockResolvedValue(row ? [row] : []),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
            returning: jest.fn<any>().mockResolvedValue(row ? [row] : []),
        };
        // Guarded PUT/DELETE now run inside db.transaction(cb) — hand the
        // callback this same mock so it behaves as its own transaction handle.
        db.transaction = jest.fn((cb: any) => cb(db));
        return db;
    }

    function buildTestApp(db: any, guards: { guardUpdate?: any; guardDelete?: any }) {
        const { Template: DbTemplate } = require('../db/schema');
        const testRouter = buildCrudRouter({ table: DbTemplate, typeName: 'TestResource', ...guards });
        const testApp = express();
        testApp.use(express.json());
        testApp.use((req, res, next) => {
            res.locals.db = db;
            next();
        });
        testApp.use('/test', testRouter);
        testApp.use(globalErrorHandler);
        return testApp;
    }

    it('guardUpdate is called with the existing row and the request body, and a thrown ServiceError maps to its status', async () => {
        const existing = { id: 1, name: 'old' };
        const guardUpdate = jest.fn(() => { throw new TestGuardError(); });
        const app = buildTestApp(mockDbWithRow(existing), { guardUpdate });

        const res = await request(app).put('/test/1').send({ name: 'new' });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('TEST_GUARD_REJECTED');
        expect(guardUpdate).toHaveBeenCalledWith(existing, expect.objectContaining({ name: 'new' }));
    });

    it('guardUpdate is skipped (and the write proceeds) when no row matches :id', async () => {
        const guardUpdate = jest.fn();
        const app = buildTestApp(mockDbWithRow(null), { guardUpdate });

        const res = await request(app).put('/test/999').send({ name: 'new' });

        expect(guardUpdate).not.toHaveBeenCalled();
        expect(res.status).not.toBe(409);
    });

    it('a guardUpdate that does not throw lets the write proceed normally', async () => {
        const existing = { id: 1, name: 'old' };
        const guardUpdate = jest.fn();
        const app = buildTestApp(mockDbWithRow(existing), { guardUpdate });

        const res = await request(app).put('/test/1').send({ name: 'new' });

        expect(guardUpdate).toHaveBeenCalled();
        expect(res.status).toBe(200);
    });

    it('guardDelete is called with the existing row and the db handle, and a thrown ServiceError maps to its status', async () => {
        const existing = { id: 1, name: 'old' };
        const db = mockDbWithRow(existing);
        const guardDelete = jest.fn(() => { throw new TestGuardError(); });
        const app = buildTestApp(db, { guardDelete });

        const res = await request(app).delete('/test/1');

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('TEST_GUARD_REJECTED');
        expect(guardDelete).toHaveBeenCalledWith(existing, db);
    });

    it('guardDelete is skipped when no row matches :id', async () => {
        const guardDelete = jest.fn();
        const app = buildTestApp(mockDbWithRow(null), { guardDelete });

        const res = await request(app).delete('/test/999');

        expect(guardDelete).not.toHaveBeenCalled();
    });

    it('a guardDelete that does not throw lets the delete proceed normally', async () => {
        const existing = { id: 1, name: 'old' };
        const guardDelete = jest.fn();
        const app = buildTestApp(mockDbWithRow(existing), { guardDelete });

        const res = await request(app).delete('/test/1');

        expect(guardDelete).toHaveBeenCalled();
        expect(res.status).toBe(200);
    });
});

describe('Route :id identifier validation (#162, #309)', () => {
    // parseInt('1abc') returns 1, so before the #162 guard PUT /templates/1abc with a valid body
    // silently updated row 1, and DELETE /templates/1abc silently deleted row 1. An id above the
    // Postgres integer range passed that guard and failed in the database. These tests pin that
    // the guard runs before any DB access and returns a typed 400 for anything that is not a
    // decimal integer from 1 to 2147483647 (#309).
    let app: express.Application;
    let dbMock: any;

    beforeEach(() => {
        jest.clearAllMocks();
        dbMock = {
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            returning: jest.fn<any>().mockResolvedValue([{ id: 1 }]),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            offset: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
        };
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        app.use('/templates', templatesRouter);
    });

    function expectInvalidIdentifier(res: request.Response, identifier: string) {
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            error: {
                code: 'INVALID_IDENTIFIER',
                message: 'Invalid Template identifier: expected an integer from 1 to 2147483647',
                details: { identifier },
            },
        });
    }

    it('GET /:id rejects partial-numeric id 1abc before touching db', async () => {
        const res = await request(app).get('/templates/1abc');
        expectInvalidIdentifier(res, '1abc');
        expect(dbMock.select).not.toHaveBeenCalled();
    });

    it('PUT /:id rejects partial-numeric id 1abc before touching db', async () => {
        // The data-corruption case from #162: without the guard, a valid body sent to
        // /templates/1abc silently updates row 1.
        (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({
            success: true,
            data: validTemplateBody
        });
        const res = await request(app)
            .put('/templates/1abc')
            .send(validTemplateBody);
        expectInvalidIdentifier(res, '1abc');
        expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('DELETE /:id rejects partial-numeric id 1abc before touching db', async () => {
        const res = await request(app).delete('/templates/1abc');
        expectInvalidIdentifier(res, '1abc');
        expect(dbMock.delete).not.toHaveBeenCalled();
    });

    it('DELETE /:id rejects partial-numeric id 1abc when param middleware is bypassed', async () => {
        const customRouter = buildCrudRouter({
            table: require('../db/schema').Template,
            typeName: 'Template',
        });
        (customRouter as any).params = {};
        const directApp = express();
        directApp.use((_req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        directApp.use('/direct', customRouter);
        directApp.use(globalErrorHandler);

        const res = await request(directApp).delete('/direct/1abc');

        expectInvalidIdentifier(res, '1abc');
        expect(dbMock.delete).not.toHaveBeenCalled();
    });

    it.each([
        ['decimal', '1.5'],
        ['negative', '-1'],
        ['hex-form', '0x10'],
        ['scientific-form', '1e2'],
        ['word', 'abc'],
        ['boolean-like', 'true'],
        ['UUID', '550e8400-e29b-41d4-a716-446655440000'],
        ['zero', '0'],
        ['just above the Postgres integer range', '2147483648'],
        ['far above the Postgres integer range', '99999999999'],
    ])('GET /:id rejects %s id %s before touching db', async (_label, id) => {
        const res = await request(app).get(`/templates/${id}`);
        expectInvalidIdentifier(res, decodeURIComponent(id));
        expect(dbMock.select).not.toHaveBeenCalled();
    });

    it.each([['1'], ['2147483647'], ['007']])('GET /:id passes in-range id %s to the db', async (id) => {
        dbMock.limit.mockResolvedValueOnce([]);
        const res = await request(app).get(`/templates/${id}`);
        expect(res.status).toBe(404);
        expect(dbMock.select).toHaveBeenCalled();
    });
});

describe('URI addressing for single-resource routes', () => {
    // openapi.json and the generated client address resources by `uri`, so the
    // same :id slot resolves either the integer row id or the row's URI.
    let app: express.Application;
    let dbMock: any;

    const uri = 'apap://t/1';
    const encodedUri = encodeURIComponent(uri);

    beforeEach(() => {
        jest.clearAllMocks();
        dbMock = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            for: jest.fn().mockReturnThis(),
            limit: jest.fn<any>().mockResolvedValue([]),
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            returning: jest.fn<any>().mockResolvedValue([{ id: 1, uri }]),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
        };
        dbMock.transaction = jest.fn((cb: any) => cb(dbMock));
        app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        app.use('/templates', templatesRouter);
    });

    // The schema module is auto-mocked in this file, so column names and bind
    // values are asserted against the real table in the unit test below. These
    // route tests pin the behaviour that regressed: a URI reaches the database
    // instead of being rejected with 400.
    it('GET resolves a percent-encoded URI against the uri column', async () => {
        dbMock.limit.mockResolvedValueOnce([{ id: 1, uri, author: 'test' }]);

        const res = await request(app).get(`/templates/${encodedUri}`);

        expect(res.status).toBe(200);
        expect(res.body.uri).toBe(uri);
        expect(dbMock.select).toHaveBeenCalled();
    });

    it('PUT resolves a percent-encoded URI against the uri column', async () => {
        (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({
            success: true,
            data: validTemplateBody,
        });
        require('./concertovalidation').concertoValidation.mockResolvedValueOnce({
            success: true,
            data: validTemplateBody,
        });

        const res = await request(app)
            .put(`/templates/${encodedUri}`)
            .send(validTemplateBody);

        expect(res.status).toBe(200);
        expect(dbMock.update).toHaveBeenCalled();
    });

    it('DELETE resolves a percent-encoded URI against the uri column', async () => {
        const res = await request(app).delete(`/templates/${encodedUri}`);

        expect(res.status).toBe(200);
        expect(dbMock.delete).toHaveBeenCalled();
    });

    it('still rejects a segment that is neither an id nor an absolute URI', async () => {
        const res = await request(app).get('/templates/not-a-uri');

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_IDENTIFIER');
        expect(dbMock.select).not.toHaveBeenCalled();
    });

    // Postgres text cannot hold NUL (U+0000), so such a URI used to reach the
    // lookup and fail it with a 500 that echoed the SQL.
    it.each(['get', 'put', 'delete'] as const)('%s rejects a URI segment containing NUL before the database', async (method) => {
        const res = await request(app)[method](`/templates/${encodeURIComponent('apap://t/1\u0000')}`);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_IDENTIFIER');
        for (const call of ['select', 'update', 'delete', 'transaction']) {
            expect(dbMock[call]).not.toHaveBeenCalled();
        }
    });
});

describe('pathIdentifierCondition', () => {
    const { Template: realTemplate } = jest.requireActual('../db/schema') as typeof import('../db/schema');

    it('matches an integer segment on id', () => {
        const compiled = new PgDialect().sqlToQuery(pathIdentifierCondition(realTemplate, '7'));

        expect(compiled.sql).toContain('"id" = $1');
        expect(compiled.params).toEqual([7]);
    });

    it('matches an absolute URI segment on uri', () => {
        const compiled = new PgDialect().sqlToQuery(
            pathIdentifierCondition(realTemplate, 'apap://t/1'),
        );

        expect(compiled.sql).toContain('"uri" = $1');
        expect(compiled.params).toEqual(['apap://t/1']);
    });

    it('returns undefined for a segment that is neither', () => {
        expect(pathIdentifierCondition(realTemplate, 'not-a-uri')).toBeUndefined();
        expect(pathIdentifierCondition(realTemplate, '1abc')).toBeUndefined();
    });

    it('returns undefined for a URI segment containing NUL (U+0000)', () => {
        expect(pathIdentifierCondition(realTemplate, 'apap://t/1\u0000')).toBeUndefined();
        expect(pathIdentifierCondition(realTemplate, 'apap:\u0000')).toBeUndefined();
    });

    it('still matches a URI segment with other control characters, which Postgres text can hold', () => {
        const compiled = new PgDialect().sqlToQuery(
            pathIdentifierCondition(realTemplate, 'apap://t/\u0001'),
        );

        expect(compiled.sql).toContain('"uri" = $1');
        expect(compiled.params).toEqual(['apap://t/\u0001']);
    });
});

describe('POST without validateBody', () => {
    it('does not crash when validateBody is not provided', async () => {
        const noValidateApp = express();
        noValidateApp.use(express.json());
        noValidateApp.use((req, res, next) => {
            res.locals.db = {
                insert: jest.fn().mockReturnThis(),
                values: jest.fn().mockReturnThis(),
                returning: jest.fn<any>().mockResolvedValue([{ id: 1 }]),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
            };
            next();
        });

        const { buildCrudRouter } = require('./crud');
        const { Template: DbTemplate } = require('../db/schema');

        // No validateBody at all
        const testRouter = buildCrudRouter({
            table: DbTemplate,
            typeName: 'templates',
        });

        noValidateApp.use('/templates', testRouter);

        const res = await request(noValidateApp)
            .post('/templates')
            .send(validTemplateBody);
        expect(res.status).not.toBe(500);
    });
});

describe('SQL injection prevention in defaultWhereClause', () => {
    let app: express.Application;
    // Captures each SQL clause passed to db.where(...). The first call is
    // the count query, the second the row query; both receive the same
    // clause built by defaultWhereClause, so index [0] is enough for tests
    // that assert the built clause shape.
    let capturedWhereClauses: any[] = [];

    beforeEach(() => {
        jest.clearAllMocks();
        capturedWhereClauses = [];
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            // Mock DB that chains fluently and returns a valid paginated shape.
            // select().from().where().limit().offset() → items array
            // select({ count }).from().where() → [{ count: 0 }]
            const chainable: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn(function (this: any, clause: any) {
                    capturedWhereClauses.push(clause);
                    return this;
                }),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
                toSQL: jest.fn<any>().mockReturnValue({ sql: '', params: [] }),
                then: jest.fn<any>().mockImplementation(function(this: any, resolve: any) {
                    // If the select was called with { count }, return count result
                    // otherwise return empty items array
                    const selectArgs = (this.select as jest.Mock).mock.calls;
                    const lastCall = selectArgs.length > 0 ? selectArgs[selectArgs.length - 1][0] as any : null;
                    if (lastCall?.count) {
                        return resolve([{ count: 0 }]);
                    }
                    return resolve([]);
                }),
                insert: jest.fn().mockReturnThis(),
                values: jest.fn().mockReturnThis(),
                returning: jest.fn<any>().mockResolvedValue([{ id: 1 }]),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                delete: jest.fn().mockReturnThis(),
            };
            res.locals.db = chainable;
            next();
        });
        app.use('/templates', templatesRouter);
        app.use('/agreements', agreementsRouter);
        app.use('/sharedmodels', sharedModelsRouter);
        app.use(globalErrorHandler);
    });

    it('rejects prototype pollution keys like toString', async () => {
        // "toString" exists on Object.prototype and would pass an `in` check
        // but should be rejected by hasOwnProperty validation
        const res = await request(app)
            .get('/templates?toString=1');
        expect(res.status).not.toBe(500);
    });

    it('rejects __proto__ key', async () => {
        const res = await request(app)
            .get('/templates?__proto__=malicious');
        expect(res.status).not.toBe(500);
    });

    it('rejects constructor key', async () => {
        const res = await request(app)
            .get('/templates?constructor=malicious');
        expect(res.status).not.toBe(500);
    });

    it('rejects keys not present as own properties on table schema', async () => {
        const res = await request(app)
            .get('/templates?nonexistentColumn=value');
        expect(res.status).not.toBe(500);
    });

    it('handles operator filter syntax without crashing', async () => {
        const res = await request(app)
            .get('/templates?version=>=%201.0.0');
        expect(res.status).not.toBe(500);
    });

    it('handles null filter value without crashing', async () => {
        const res = await request(app)
            .get('/templates?author=null');
        expect(res.status).not.toBe(500);
    });

    // Case-insensitive filter via `~` prefix (closes #125). Original bug: a
    // template created by "Purushotham" was not findable by `?author=purushotham`
    // or `?author=Purushotham` because the router built a case-sensitive
    // equality clause. The `~` prefix opts the value into an ILIKE comparison,
    // which Postgres treats as case-insensitive. Backwards compatible: existing
    // queries without the prefix keep the case-sensitive equality behaviour.
    it('does not crash when ~ prefix requests a case-insensitive match', async () => {
        const res = await request(app)
            .get('/templates?author=~Rob');
        expect(res.status).not.toBe(500);
    });

    it('does not crash when ~ prefix is used with an empty operand', async () => {
        // `?author=~` after the tilde is an empty value; the router should
        // still handle it (Postgres ILIKE against an empty string is a valid
        // query, matches empty string columns only). The point is no crash.
        const res = await request(app)
            .get('/templates?author=~');
        expect(res.status).not.toBe(500);
    });

    it('~ prefix escapes % and _ so they match literally, not as ILIKE wildcards', async () => {
        // Prior to the escape fix, `?author=~%admin%` silently became a
        // contains-match (ILIKE '%admin%'). The `~` operator advertises
        // case-insensitive EQUALITY, so `%` and `_` must be escaped and
        // matched as literal characters. This test compiles the SQL clause
        // that defaultWhereClause emits and asserts the operand is escaped
        // AND the SQL carries `ESCAPE '\'`. A test that only asserts
        // non-500 (like the earlier "SQL-like metacharacters" version)
        // would pass against the buggy pre-fix code because unescaped
        // wildcards also do not crash, they just silently over-match.
        const { PgDialect } = require('drizzle-orm/pg-core');
        const dialect = new PgDialect();

        const res = await request(app)
            .get('/templates?author=~%25admin%25');
        expect(res.status).not.toBe(500);

        // Serialize the captured where-clause and assert the escape shape.
        // capturedWhereClauses[0] is the count-query clause, [1] the row
        // query; both are built from the same defaultWhereClause output so
        // either works.
        expect(capturedWhereClauses.length).toBeGreaterThan(0);
        const compiled = dialect.sqlToQuery(capturedWhereClauses[0]);
        expect(compiled.sql).toContain('ILIKE');
        expect(compiled.sql).toContain("ESCAPE '\\'");
        expect(compiled.params).toContain('\\%admin\\%');
    });

    it('~ prefix on non-metacharacter operand still passes the operand as-is under ILIKE', async () => {
        // Baseline: without metacharacters, escape is a no-op and the
        // ILIKE + ESCAPE clause still forms correctly.
        const { PgDialect } = require('drizzle-orm/pg-core');
        const dialect = new PgDialect();

        const res = await request(app)
            .get('/templates?author=~Rob');
        expect(res.status).not.toBe(500);

        expect(capturedWhereClauses.length).toBeGreaterThan(0);
        const compiled = dialect.sqlToQuery(capturedWhereClauses[0]);
        expect(compiled.sql).toContain('ILIKE');
        expect(compiled.sql).toContain("ESCAPE '\\'");
        expect(compiled.params).toContain('Rob');
    });

    // #300: Express's extended query parser reads `uri[x]=a` as an object.
    // parseQueryParams left the filter undefined but kept the key, so the
    // default equality branch built `"uri" = ` with no operand and Postgres
    // failed the query with a 500 that echoed the SQL.
    describe('object-shaped filter values (#300)', () => {
        it.each([
            ['/templates', 'uri%5Bx%5D=a', 'uri'],
            ['/agreements', 'uri%5Bx%5D=a', 'uri'],
            ['/sharedmodels', 'uri%5Bx%5D=a', 'uri'],
            ['/templates', 'id%5Bgt%5D=1', 'id'],
            ['/templates', 'uri%5B0%5D%5Bx%5D=a', 'uri'],
        ])('GET %s?%s returns a typed 400 before building SQL', async (path, query, parameter) => {
            const res = await request(app).get(`${path}?${query}`);

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                error: {
                    code: 'INVALID_QUERY_PARAMETER',
                    message: `Invalid value for query parameter "${parameter}": expected a string`,
                    details: { parameter },
                },
            });
            expect(capturedWhereClauses).toHaveLength(0);
        });

        it('still ignores an object-shaped value on a key that is not a column', async () => {
            const res = await request(app).get('/templates?notAColumn%5Bx%5D=a');

            expect(res.status).toBe(200);
        });

        it('still filters on the first value when a repeated filter mixes a string and an object', async () => {
            // qs parses `uri=b&uri[x]=a` as ['b', { x: 'a' }]; the first value wins (#249).
            const { PgDialect } = require('drizzle-orm/pg-core');
            const res = await request(app).get('/templates?uri=b&uri%5Bx%5D=a');

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe('"uri" = $1');
            expect(compiled.params).toEqual(['b']);
        });

        it('still filters on a scalar value', async () => {
            const { PgDialect } = require('drizzle-orm/pg-core');
            const res = await request(app).get('/templates?uri=a');

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe('"uri" = $1');
            expect(compiled.params).toEqual(['a']);
        });
    });

    it('~ prefix on non-text columns (such as integer id) is safely skipped without emitting ILIKE or throwing 500', async () => {
        const dialect = new PgDialect();

        // 1. Numeric operand on non-text column is skipped (no where clause generated, returns 200)
        const resNumeric = await request(app).get('/templates?id=~5');
        expect(resNumeric.status).toBe(200);
        expect(capturedWhereClauses[0]).toBeUndefined();

        // 2. Non-numeric operand on non-text column is safely skipped without type error (returns 200)
        capturedWhereClauses = [];
        const resNonNumeric = await request(app).get('/templates?id=~abc');
        expect(resNonNumeric.status).toBe(200);
        expect(capturedWhereClauses[0]).toBeUndefined();

        // 3. Valid text filter alongside non-text filter: non-text is skipped, text ILIKE is preserved
        capturedWhereClauses = [];
        const resMixed = await request(app).get('/templates?id=~abc&author=~Rob');
        expect(resMixed.status).toBe(200);
        expect(capturedWhereClauses.length).toBeGreaterThan(0);
        const compiled = dialect.sqlToQuery(capturedWhereClauses[0]);
        expect(compiled.sql).toContain('"author" ILIKE');
        expect(compiled.sql).not.toContain('"id"');
        expect(compiled.params).toContain('Rob');
    });

    // #340: a value that cannot be an integer, filtered against an integer
    // column, made Postgres fail the query ("invalid input syntax for type
    // integer" or "out of range"), which surfaced as a 500 that echoed the SQL.
    describe('non-integer values on integer columns (#340)', () => {
        it.each([
            ['/templates', 'id=abc'],
            ['/agreements', 'id=abc'],
            ['/sharedmodels', 'id=abc'],
            ['/agreements', 'id=1.5'],
            ['/agreements', 'id=true'],
            ['/agreements', 'id=2147483648'],
            ['/agreements', 'id=%3E%3D2147483648'],
            ['/agreements', 'id=%3E%3Dabc'],
            ['/agreements', 'id=%3C1.5'],
            ['/agreements', 'id='],
            ['/agreements', 'id=%20'],
            // #616: reject non-decimal literals that Number() coerces to integers
            ['/templates', 'id=0x10'],
            ['/sharedmodels', 'id=0x10'],
            ['/agreements', 'id=0x10'],
            ['/agreements', 'id=1e2'],
            ['/agreements', 'id=1.0'],
            ['/agreements', 'id=0b10'],
            ['/agreements', 'id=0o10'],
            ['/agreements', 'id=%2B1'],
            ['/agreements', 'id=%3E%3D0x10'],
            ['/agreements', 'id=%3C%3D1e2'],
            ['/agreements', 'id=%3E1.0'],
            ['/agreements', 'id=!=0b10'],
        ])('GET %s?%s returns a typed 400 before building SQL', async (path, query) => {
            const res = await request(app).get(`${path}?${query}`);

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                error: {
                    code: 'INVALID_QUERY_PARAMETER',
                    message: 'Invalid value for query parameter "id": expected an integer',
                    details: { parameter: 'id' },
                },
            });
            expect(capturedWhereClauses).toHaveLength(0);
        });

        it.each([
            ['id=5', '"id" = $1', [5]],
            ['id=0', '"id" = $1', [0]],
            ['id=-0', '"id" = $1', [0]],
            ['id=-5', '"id" = $1', [-5]],
            ['id=-2147483648', '"id" = $1', [-2147483648]],
            ['id=%3E%3D2', '"id" >= $1', [2]],
            ['id=%3C2147483647', '"id" < $1', [2147483647]],
            ['id=%3E-10', '"id" > $1', [-10]],
            ['id=null', '"id" IS NULL', []],
        ])('still filters on a valid integer: ?%s', async (query, expectedSql, expectedParams) => {
            const { PgDialect } = require('drizzle-orm/pg-core');
            const res = await request(app).get(`/agreements?${query}`);

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
            expect(compiled.params).toEqual(expectedParams);
        });

        it('does not apply the integer check to text columns', async () => {
            const res = await request(app).get('/templates?author=abc');

            expect(res.status).toBe(200);
        });
    });

    // Postgres text cannot hold NUL (U+0000). A filter value with one made
    // Postgres fail the query (SQLSTATE 22021, `invalid byte sequence for
    // encoding "UTF8": 0x00`), which surfaced as a 500 that echoed the SQL.
    describe('filter values containing NUL', () => {
        it.each([
            ['/templates', 'author=a%00b', 'author'],
            ['/templates', 'author=~a%00b', 'author'],
            ['/templates', 'author=%3E%3Da%00b', 'author'],
            ['/templates', 'displayName=%00', 'displayName'],
            ['/templates', 'author=abc&uri=a%00b', 'uri'],
            ['/agreements', 'uri=a%00b', 'uri'],
            ['/agreements', 'agreementStatus=%00', 'agreementStatus'],
            ['/agreements', 'id=1%00', 'id'],
            ['/sharedmodels', 'uri=a%00b', 'uri'],
        ])('GET %s?%s returns a typed 400 before building SQL', async (path, query, parameter) => {
            const res = await request(app).get(`${path}?${query}`);

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                error: {
                    code: 'INVALID_QUERY_PARAMETER',
                    message: `Invalid value for query parameter "${parameter}": expected a value without NUL (U+0000) characters`,
                    details: { parameter },
                },
            });
            expect(capturedWhereClauses).toHaveLength(0);
        });

        it('still ignores a NUL value on a key that is not a column', async () => {
            const res = await request(app).get('/templates?notAColumn=a%00b');

            expect(res.status).toBe(200);
        });

        it('still filters on other control characters, which Postgres text can hold', async () => {
            const res = await request(app).get('/templates?author=a%01b');

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe('"author" = $1');
            expect(compiled.params).toEqual(['a\u0001b']);
        });
    });

        describe('enum, json/array, and text operator column-type guards', () => {
        it.each([
            ['agreementStatus=INVALID'],
            ['agreementStatus='],
            ['agreementStatus=!=INVALID'],
            ['agreementStatus=%3E%3DDRAFT'],
            ['agreementStatus=%3CDRAFT'],
        ])('rejects invalid enum filter GET /agreements?%s with 400 before building SQL', async (query) => {
            const res = await request(app).get(`/agreements?${query}`);

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                error: {
                    code: 'INVALID_QUERY_PARAMETER',
                    message: 'Invalid value for query parameter "agreementStatus": expected one of: DRAFT, SIGNING, COMPLETED, SUPERSEDED',
                    details: { parameter: 'agreementStatus' },
                },
            });
            expect(capturedWhereClauses).toHaveLength(0);
        });

        it.each([
            ['agreementStatus=DRAFT', '"agreement_status" = $1', ['DRAFT']],
            ['agreementStatus=!=DRAFT', '"agreement_status" != $1', ['DRAFT']],
            ['agreementStatus=%3C%3ECOMPLETED', '"agreement_status" <> $1', ['COMPLETED']],
            ['agreementStatus=null', '"agreement_status" IS NULL', []],
        ])('allows valid enum filter GET /agreements?%s', async (query, expectedSql, expectedParams) => {
            const res = await request(app).get(`/agreements?${query}`);

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
            expect(compiled.params).toEqual(expectedParams);
        });

        it.each([
            ['/agreements', 'data=foo', 'data'],
            ['/agreements', 'data=%3E%3D1', 'data'],
            ['/templates', 'keywords=bar', 'keywords'],
            ['/templates', 'keywords=!=bar', 'keywords'],
        ])('rejects non-null scalar filter GET %s?%s on JSON/array column with 400', async (path, query, parameter) => {
            const res = await request(app).get(`${path}?${query}`);

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                error: {
                    code: 'INVALID_QUERY_PARAMETER',
                    message: `Invalid value for query parameter "${parameter}": expected null`,
                    details: { parameter },
                },
            });
            expect(capturedWhereClauses).toHaveLength(0);
        });

        it.each([
            ['/agreements', 'data=null', '"data" IS NULL'],
            ['/templates', 'keywords=null', '"keywords" IS NULL'],
        ])('preserves IS NULL for GET %s?%s on JSON/array column', async (path, query, expectedSql) => {
            const res = await request(app).get(`${path}?${query}`);

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
            expect(compiled.params).toEqual([]);
        });

        it.each([
            ['/templates', 'author=!=null', '"author" IS NOT NULL'],
            ['/templates', 'author=%3C%3Enull', '"author" IS NOT NULL'],
            ['/templates', 'author=!=%20null', '"author" IS NOT NULL'],
            ['/agreements', 'id=!=null', '"id" IS NOT NULL'],
            ['/agreements', 'id=%3C%3Enull', '"id" IS NOT NULL'],
            ['/agreements', 'agreementStatus=!=null', '"agreement_status" IS NOT NULL'],
            ['/agreements', 'agreementStatus=%3C%3Enull', '"agreement_status" IS NOT NULL'],
            ['/agreements', 'data=!=null', '"data" IS NOT NULL'],
            ['/agreements', 'data=%3C%3Enull', '"data" IS NOT NULL'],
            ['/templates', 'keywords=!=null', '"keywords" IS NOT NULL'],
            ['/templates', 'keywords=%3C%3Enull', '"keywords" IS NOT NULL'],
        ])('emits IS NOT NULL with no bound params for GET %s?%s', async (path, query, expectedSql) => {
            const res = await request(app).get(`${path}?${query}`);

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
            expect(compiled.params).toEqual([]);
        });

        it.each([
            ['version=%3E%3D1', '"version" >= $1', ['1']],
            ['version=%3C2.0', '"version" < $1', ['2.0']],
            ['author=!=true', '"author" != $1', ['true']],
        ])('keeps numeric-looking and boolean-looking operator operands as strings on text columns: ?%s', async (query, expectedSql, expectedParams) => {
            const res = await request(app).get(`/templates?${query}`);

            expect(res.status).toBe(200);
            const compiled = new PgDialect().sqlToQuery(capturedWhereClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
            expect(compiled.params).toEqual(expectedParams);
        });
    });
    
});

function createRequest(query: Request['query']): Request {
    return {
        query
    } as Request;
}

describe('parseQueryParams', () => {
    it('falls back to page one when a safe page would produce an unsafe offset', () => {
        const page = String(Math.floor(Number.MAX_SAFE_INTEGER / 100) + 2);
        expect(parseQueryParams(createRequest({ page, limit: '100' })).page).toBe(1);
        expect(parseQueryParams(createRequest({ page, limit: '1' })).page).toBe(Number(page));
    });
    it('falls back to safe defaults for non-numeric pagination params', () => {
        const queryParams = parseQueryParams(createRequest({
            page: 'abc',
            limit: 'foo'
        }));

        expect(queryParams.page).toBe(1);
        expect(queryParams.limit).toBe(100);
    });

    it('rejects partially numeric and non-decimal pagination values', () => {
        const queryParams = parseQueryParams(createRequest({
            page: '12abc',
            limit: '0x10'
        }));

        expect(queryParams.page).toBe(1);
        expect(queryParams.limit).toBe(100);
    });

    it('uses the first repeated query param and still clamps values', () => {
        const queryParams = parseQueryParams(createRequest({
            page: ['2', '3'],
            limit: ['250', '10'],
            sortBy: ['createdAt', 'updatedAt'],
            sortOrder: ['DESC', 'asc']
        }));

        expect(queryParams.page).toBe(2);
        expect(queryParams.limit).toBe(100);
        expect(queryParams.sortBy).toBe('createdAt');
        expect(queryParams.sortOrder).toBe('desc');
    });
    it('uses the first repeated query param for filters', () => {
        const req = {
            query: {
                author: ['Rob', 'Bob']
            }
        } as unknown as Request;
        const result = parseQueryParams(req);

        expect(result.filters?.author).toBe('Rob');
    });
});

// Coverage additions for the CRUD router happy paths + boundary shapes that
// PR #165 (@Thomas-Sedhom, opened April 2026) originally targeted. That PR
// went stale before landing and the router surface has since been hardened
// with SQL-injection guards (bdc536e), strict numeric-ID parsing (#208),
// 404-on-missing DELETE (#180), pagination guards (#177), and pagination
// query parsing hardening (5e6782d). This section fills gaps not already
// covered by those hardening PRs: GET / list envelope + pagination shape,
// GET /:id happy + 404, and POST / happy path.
describe('GET / list route (envelope + pagination shape)', () => {
    let app: express.Application;
    let dbMock: any;
    // The list route runs two sequential awaits: a count query
    // (db.select({count}).from().where() -> [{count: N}]) then an items
    // query (db.select().from().where().limit().offset() -> [rows...]).
    // Both terminate at different points in the fluent chain, so instead
    // of chasing which method .mockResolvedValueOnce should target,
    // intercept the shared `then` on the mock and pop from a queue.
    let awaitQueue: any[];

    beforeEach(() => {
        jest.clearAllMocks();
        awaitQueue = [];
        dbMock = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            offset: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            returning: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
            then(onF: any, onR: any) {
                const value = awaitQueue.shift() ?? [];
                return Promise.resolve(value).then(onF, onR);
            },
        };
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        app.use('/templates', templatesRouter);
        app.use(globalErrorHandler);
    });

    it('returns PaginatedResponse envelope with items + total + page + limit + totalPages', async () => {
        // Queue is [count-result, items-result] in order of await.
        const items = [{ id: 1, uri: 'apap://a' }, { id: 2, uri: 'apap://b' }];
        awaitQueue = [[{ count: 42 }], items];

        const res = await request(app).get('/templates');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            // Responses are projected to the published Concerto Template shape:
            // `$class` is required and DB-only fields (`id`) are omitted.
            items: items.map(({ uri }) => ({
                $class: 'org.accordproject.protocol@1.0.0.Template',
                $identifier: uri,
                uri,
            })),
            total: 42,
            page: 1,
            limit: 100,
            totalPages: 1,
        });
    });

    it('returns an empty items array + total=0 when the table has no rows', async () => {
        awaitQueue = [[{ count: 0 }], []];

        const res = await request(app).get('/templates');

        expect(res.status).toBe(200);
        expect(res.body.items).toEqual([]);
        expect(res.body.total).toBe(0);
        expect(res.body.totalPages).toBe(0);
    });

    it('paginates past total: page beyond last returns empty items but preserves total', async () => {
        // 5 rows total, page=3 at limit=10 asks for rows 21..30 which do
        // not exist. Total metadata must still reflect the true row count so
        // the client can render "showing 0 of 5" instead of an outright 404.
        awaitQueue = [[{ count: 5 }], []];

        const res = await request(app).get('/templates?page=3&limit=10');

        expect(res.status).toBe(200);
        expect(res.body.items).toEqual([]);
        expect(res.body.total).toBe(5);
        expect(res.body.page).toBe(3);
        expect(res.body.limit).toBe(10);
        expect(res.body.totalPages).toBe(1);
    });

    it('computes totalPages as ceil(total / limit)', async () => {
        // 47 rows at limit=20 -> ceil(47/20) = 3 pages.
        awaitQueue = [[{ count: 47 }], []];

        const res = await request(app).get('/templates?limit=20');

        expect(res.body.total).toBe(47);
        expect(res.body.limit).toBe(20);
        expect(res.body.totalPages).toBe(3);
    });
});

describe('GET /:id single-fetch route', () => {
    let app: express.Application;
    let dbMock: any;

    beforeEach(() => {
        jest.clearAllMocks();
        dbMock = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            offset: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            returning: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
        };
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        app.use('/templates', templatesRouter);
    });

    it('returns 200 with the row when the id exists', async () => {
        const row = { id: 7, uri: 'apap://t/7', author: 'test' };
        // Single-lookup queries terminate at `.limit(1)`.
        dbMock.limit.mockResolvedValueOnce([row]);

        const res = await request(app).get('/templates/7');

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            $identifier: 'apap://t/7',
            uri: 'apap://t/7',
        });
        expect(res.body).not.toHaveProperty('id');
    });

    it('returns 404 when the id does not exist', async () => {
        dbMock.limit.mockResolvedValueOnce([]);

        const res = await request(app).get('/templates/999');

        expect(res.status).toBe(404);
    });
});

describe('POST / happy path', () => {
    // Existing "POST without validateBody" and "PUT /:id validation" blocks
    // above cover POST rejection paths; this test pins the accept-and-insert
    // wire shape so a regression in the insert-and-return path is caught.
    let app: express.Application;
    let dbMock: any;

    beforeEach(() => {
        jest.clearAllMocks();
        dbMock = {
            insert: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            returning: jest.fn<any>().mockResolvedValue([{ id: 42, uri: 'apap://new' }]),
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            offset: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            update: jest.fn().mockReturnThis(),
            set: jest.fn().mockReturnThis(),
            delete: jest.fn().mockReturnThis(),
        };
        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        app.use('/templates', templatesRouter);
    });

    it('inserts a valid body and returns 200 with the created row', async () => {
    const validPostTemplateBody = {
        ...validTemplateBody,
        templateModel: {
            typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel'
        }
    };

    (mockedSchema.safeParse as any) = jest.fn().mockReturnValue({
        success: true,
        data: validPostTemplateBody,
    });

    const valModule = require('./concertovalidation');
    valModule.concertoValidation.mockResolvedValueOnce({
        success: true,
        data: validPostTemplateBody,
    });

    jest.spyOn(db, 'templateFromDatabase').mockResolvedValueOnce({
        getTemplateModel: () => ({
            getFullyQualifiedName: () =>
                'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel'
        })
    } as any);

    const res = await request(app)
        .post('/templates')
        .send(validPostTemplateBody);

    expect(res.status).toBe(200);
    expect(dbMock.insert).toHaveBeenCalled();
    expect(dbMock.values).toHaveBeenCalled();
});
});

describe('table-column validation against non-column Drizzle properties', () => {
    let app: express.Application;
    let capturedWhereClauses: any[];
    let capturedOrderClauses: any[];

    beforeEach(() => {
        jest.clearAllMocks();
        capturedWhereClauses = [];
        capturedOrderClauses = [];
        app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            const chainable: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn(function (this: any, clause: any) {
                    capturedWhereClauses.push(clause);
                    return this;
                }),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
                orderBy: jest.fn(function (this: any, clause: any) {
                    capturedOrderClauses.push(clause);
                    return this;
                }),
                then: jest.fn<any>().mockImplementation(function (this: any, resolve: any) {
                    const selectArgs = (this.select as jest.Mock).mock.calls;
                    const lastCall = selectArgs.length > 0 ? selectArgs[selectArgs.length - 1][0] as any : null;
                    if (lastCall?.count) {
                        return resolve([{ count: 0 }]);
                    }
                    return resolve([]);
                }),
            };
            res.locals.db = chainable;
            next();
        });
        app.use('/templates', buildCrudRouter({ table: RealTemplate, typeName: 'Template' }));
        app.use(globalErrorHandler);
    });

    it.each([
        'enableRLS=foo',
        'enableRLS%5Bx%5D=1',
        'toString=1',
        'constructor=malicious',
        '__proto__=malicious',
    ])('ignores non-column filter ?%s without generating a WHERE clause or 400 error', async (query) => {
        const res = await request(app).get(`/templates?${query}`);

        expect(res.status).toBe(200);
        expect(capturedWhereClauses.every((clause) => clause === undefined)).toBe(true);
    });

    it.each([
        'sortBy=enableRLS&sortOrder=asc',
        'sortBy=enableRLS&sortOrder=desc',
        'sortBy=toString&sortOrder=asc',
        'sortBy=constructor&sortOrder=desc',
        'sortBy=__proto__&sortOrder=asc',
    ])('ignores non-column sort ?%s instead of passing a non-column to asc/desc', async (query) => {
        const res = await request(app).get(`/templates?${query}`);

        expect(res.status).toBe(200);
        expect(capturedOrderClauses).toHaveLength(0);
    });

    it('still filters and sorts normally on valid Template columns', async () => {
        const dialect = new PgDialect();
        const res = await request(app).get('/templates?author=Accord&sortBy=author&sortOrder=desc');

        expect(res.status).toBe(200);
        expect(capturedWhereClauses[0]).toBeDefined();
        const compiledWhere = dialect.sqlToQuery(capturedWhereClauses[0]);
        expect(compiledWhere.sql).toBe('"author" = $1');
        expect(compiledWhere.params).toEqual(['Accord']);

        expect(capturedOrderClauses.length).toBeGreaterThan(0);
        const compiledOrder = dialect.sqlToQuery(capturedOrderClauses[0]);
        expect(compiledOrder.sql).toBe('"Template"."author" desc, "Template"."id" asc');
    });
});

describe('non-orderable columns in sortBy', () => {
    let app: express.Application;
    let dbSelectSpy: jest.Mock;
    let capturedOrderClauses: any[];

    beforeEach(() => {
        jest.clearAllMocks();
        capturedOrderClauses = [];
        app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            dbSelectSpy = jest.fn().mockReturnThis();
            const chainable: any = {
                select: dbSelectSpy,
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
                orderBy: jest.fn(function (this: any, clause: any) {
                    capturedOrderClauses.push(clause);
                    return this;
                }),
                then: jest.fn<any>().mockImplementation(function (_resolve: any) {
                    const selectArgs = dbSelectSpy.mock.calls;
                    const lastCall = selectArgs.length > 0 ? selectArgs[selectArgs.length - 1][0] as any : null;
                    if (lastCall?.count) {
                        return _resolve([{ count: 0 }]);
                    }
                    return _resolve([]);
                }),
            };
            res.locals.db = chainable;
            next();
        });
        app.use('/templates', templatesRouter);
        app.use('/agreements', agreementsRouter);
        app.use('/sharedmodels', sharedModelsRouter);
        app.use(globalErrorHandler);
    });

    it.each([
        ['/templates', 'metadata'],
        ['/templates', 'logo'],
        ['/templates', 'templateModel'],
        ['/templates', 'text'],
        ['/templates', 'logic'],
        ['/templates', 'sampleRequest'],
        ['/agreements', 'data'],
        ['/agreements', 'state'],
        ['/agreements', 'metadata'],
        ['/sharedmodels', 'model'],
    ])('GET %s?sortBy=%s rejects PgJson columns with typed 400 before querying DB', async (path, column) => {
        const res = await request(app).get(`${path}?sortBy=${column}`);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            error: {
                code: 'INVALID_QUERY_PARAMETER',
                message: 'Invalid value for query parameter "sortBy": expected an orderable column',
                details: { parameter: 'sortBy' },
            },
        });
        expect(dbSelectSpy).not.toHaveBeenCalled();
        expect(capturedOrderClauses).toHaveLength(0);
    });

    it.each(['asc', 'desc', 'DESC'])('rejects PgJson sortBy regardless of sortOrder=%s', async (order) => {
        const res = await request(app).get(`/agreements?sortBy=data&sortOrder=${order}`);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_QUERY_PARAMETER');
        expect(dbSelectSpy).not.toHaveBeenCalled();
    });

    it.each([
        'agreementParties',
        'signatures',
        'historyEntries',
        'attachments',
    ])('GET /agreements?sortBy=%s rejects json[] columns with typed 400 before querying DB', async (column) => {
        const res = await request(app).get(`/agreements?sortBy=${column}`);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_QUERY_PARAMETER');
        expect(dbSelectSpy).not.toHaveBeenCalled();
    });

    it('uses the first repeated sortBy parameter consistently', async () => {
        const rejected = await request(app).get('/agreements?sortBy=data&sortBy=uri');
        expect(rejected.status).toBe(400);
        expect(dbSelectSpy).not.toHaveBeenCalled();

        const allowed = await request(app).get('/agreements?sortBy=uri&sortBy=data');
        expect(allowed.status).toBe(200);
        const compiled = new PgDialect().sqlToQuery(capturedOrderClauses[0]);
        expect(compiled.sql).toBe('"Agreement"."uri" asc, "Agreement"."id" asc');
    });

    it.each([
        ['/templates', 'keywords', 'asc', '"Template"."keywords" asc, "Template"."id" asc'],
        ['/agreements', 'references', 'desc', '"Agreement"."references" desc, "Agreement"."id" asc'],
        ['/agreements', 'agreementStatus', 'asc', '"Agreement"."agreementStatus" asc, "Agreement"."id" asc'],
        ['/sharedmodels', 'uri', 'desc', '"SharedModel"."uri" desc, "SharedModel"."id" asc'],
    ])(
        'appends the id tie-breaker for orderable scalar, enum, and text[] columns: %s?sortBy=%s&sortOrder=%s',
        async (path, column, order, expectedSql) => {
            const res = await request(app).get(`${path}?sortBy=${column}&sortOrder=${order}`);

            expect(res.status).toBe(200);
            expect(capturedOrderClauses.length).toBeGreaterThan(0);
            const compiled = new PgDialect().sqlToQuery(capturedOrderClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
        },
    );

    it.each([
        ['/templates', 'id', 'desc', '"Template"."id" desc'],
        ['/agreements', 'id', 'asc', '"Agreement"."id" asc'],
    ])(
        'does not duplicate the id tie-breaker when sorting by id: %s?sortBy=%s&sortOrder=%s',
        async (path, column, order, expectedSql) => {
            const res = await request(app).get(`${path}?sortBy=${column}&sortOrder=${order}`);

            expect(res.status).toBe(200);
            expect(capturedOrderClauses.length).toBeGreaterThan(0);
            const compiled = new PgDialect().sqlToQuery(capturedOrderClauses[0]);
            expect(compiled.sql).toBe(expectedSql);
        },
    );

    it('still falls back to default id ordering (or skips) for empty and unknown sortBy values', async () => {
        const dialect = new PgDialect();

        const emptyRes = await request(app).get('/agreements?sortBy=');
        expect(emptyRes.status).toBe(200);
        expect(dialect.sqlToQuery(capturedOrderClauses[0]).sql).toBe('"Agreement"."id" asc');

        capturedOrderClauses = [];
        const unknownRes = await request(app).get('/agreements?sortBy=nonexistentColumn');
        expect(unknownRes.status).toBe(200);
        expect(dialect.sqlToQuery(capturedOrderClauses[0]).sql).toBe('"Agreement"."id" asc');

        capturedOrderClauses = [];
        const sharedModelUnknownRes = await request(app).get('/sharedmodels?sortBy=nonexistentColumn');
        expect(sharedModelUnknownRes.status).toBe(200);
        expect(capturedOrderClauses).toHaveLength(0);
    });
});

describe('two-stage validation preserves $class and unknown keys for custom validator', () => {
    const buildTwoStageApp = (customImpl: jest.Mock<any>, orgId?: string) => {
        const { buildCrudRouter } = require('./crud');
        const { SharedModel, SharedModelInsertSchema } = require('../db/schema');

        const insertValues = jest.fn<any>().mockReturnThis();
        const updateSet = jest.fn<any>().mockReturnThis();
        const dbMock: any = {
            insert: jest.fn<any>().mockReturnThis(),
            values: insertValues,
            update: jest.fn<any>().mockReturnThis(),
            set: updateSet,
            where: jest.fn<any>().mockReturnThis(),
            returning: jest.fn<any>().mockResolvedValue([{ id: 1, uri: 'https://models.accordproject.org/a.cto', model: {} }]),
        };

        const app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            res.locals.db = dbMock;
            if (orgId !== undefined) {
                res.locals.orgId = orgId;
            }
            next();
        });
        app.use('/sharedmodels', buildCrudRouter({
            table: SharedModel,
            typeName: 'SharedModel',
            validateBody: {
                schema: SharedModelInsertSchema as any,
                custom: customImpl,
            },
        }));
        app.use(globalErrorHandler);
        return { app, dbMock, insertValues, updateSet };
    };

    const payloadWithExtraAndBadClass = {
        $class: 'org.evil.Fake@1.0.0.Hack',
        displyName: 'typo',
        uri: 'https://models.accordproject.org/a.cto',
        model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] as any[] },
    };

    it('passes $class and unknown keys through to validateBody.custom on POST without injecting organization', async () => {
        const customMock = jest.fn<any>().mockResolvedValue({
            success: false,
            error: { errors: [{ message: 'Invalid $class or unexpected property' }] },
        });
        const { app, dbMock } = buildTwoStageApp(customMock);

        const res = await request(app)
            .post('/sharedmodels')
            .send(payloadWithExtraAndBadClass);

        expect(res.status).toBe(400);
        expect(customMock).toHaveBeenCalledTimes(1);
        const receivedBody = customMock.mock.calls[0][0];
        expect(receivedBody).toHaveProperty('$class', 'org.evil.Fake@1.0.0.Hack');
        expect(receivedBody).toHaveProperty('displyName', 'typo');
        expect(receivedBody).not.toHaveProperty('organization');
        expect(dbMock.insert).not.toHaveBeenCalled();
    });

    it('passes $class and unknown keys through to validateBody.custom on PUT without injecting organization', async () => {
        const customMock = jest.fn<any>().mockResolvedValue({
            success: false,
            error: { errors: [{ message: 'Invalid $class or unexpected property' }] },
        });
        const { app, dbMock } = buildTwoStageApp(customMock);

        const res = await request(app)
            .put('/sharedmodels/1')
            .send(payloadWithExtraAndBadClass);

        expect(res.status).toBe(400);
        expect(customMock).toHaveBeenCalledTimes(1);
        const receivedBody = customMock.mock.calls[0][0];
        expect(receivedBody).toHaveProperty('$class', 'org.evil.Fake@1.0.0.Hack');
        expect(receivedBody).toHaveProperty('displyName', 'typo');
        expect(receivedBody).not.toHaveProperty('organization');
        expect(dbMock.update).not.toHaveBeenCalled();
    });

    it('persists custom validator output on POST and PUT without injecting organization: undefined', async () => {
        const validated = {
            $class: 'org.accordproject.protocol@1.0.0.SharedModel',
            uri: 'https://models.accordproject.org/a.cto',
            model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] as any[] },
        };
        const customMock = jest.fn<any>().mockResolvedValue({ success: true, data: validated });
        const { app, insertValues, updateSet } = buildTwoStageApp(customMock);

        const postRes = await request(app)
            .post('/sharedmodels')
            .send(validated);
        expect(postRes.status).toBe(200);
        expect(customMock.mock.calls[0][0]).not.toHaveProperty('organization');
        expect(insertValues).toHaveBeenCalledWith(validated);

        const putRes = await request(app)
            .put('/sharedmodels/1')
            .send(validated);
        expect(putRes.status).toBe(200);
        expect(customMock.mock.calls[1][0]).not.toHaveProperty('organization');
        expect(updateSet).toHaveBeenCalledWith(validated);
    });
});

describe('PUT /:id explicit-null preservation after custom validation', () => {
    const buildAgreementApp = (opts: {
        custom: jest.Mock<any>;
        guardUpdate?: jest.Mock<any>;
        withSchema?: boolean;
    }) => {
        const { Agreement, AgreementInsertSchema } = require('../db/schema');
        const updateSet = jest.fn<any>().mockReturnThis();
        const dbMock: any = {
            select: jest.fn<any>().mockReturnThis(),
            from: jest.fn<any>().mockReturnThis(),
            where: jest.fn<any>().mockReturnThis(),
            for: jest.fn<any>().mockReturnThis(),
            limit: jest.fn<any>().mockResolvedValue([{ id: 1, agreementStatus: 'DRAFT', data: { price: 10 } }]),
            update: jest.fn<any>().mockReturnThis(),
            set: updateSet,
            returning: jest.fn<any>().mockResolvedValue([{ id: 1, agreementStatus: 'DRAFT', data: { price: 10 } }]),
        };
        dbMock.transaction = jest.fn((cb: any) => cb(dbMock));

        const app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            res.locals.db = dbMock;
            next();
        });
        app.use('/agreements', buildCrudRouter({
            table: Agreement,
            typeName: 'Agreement',
            validateBody: {
                ...(opts.withSchema === false ? {} : { schema: AgreementInsertSchema as any }),
                custom: opts.custom,
            },
            guardUpdate: opts.guardUpdate,
        }));
        app.use(globalErrorHandler);
        return { app, dbMock, updateSet };
    };

    const stripNullsCustomValidator = () =>
        jest.fn<any>().mockImplementation(async (body: Record<string, unknown>) => {
            const stripped = Object.fromEntries(
                Object.entries(body).filter(([, value]) => value !== null),
            );
            return {
                success: true,
                data: {
                    $class: 'org.accordproject.protocol@1.0.0.Agreement',
                    ...stripped,
                },
            };
        });

    const basePayload = {
        uri: 'apap://agreement-null-test',
        template: 'resource:org.accordproject.protocol@1.0.0.Template#t1',
        agreementStatus: 'DRAFT',
        data: { price: 10 },
    };

    it('restores explicit null values for Zod-validated nullable columns after custom validation drops them', async () => {
        const guardUpdate = jest.fn();
        const { app, updateSet } = buildAgreementApp({
            custom: stripNullsCustomValidator(),
            guardUpdate,
        });

        const res = await request(app)
            .put('/agreements/1')
            .send({
                ...basePayload,
                metadata: null,
                references: null,
                state: null,
            });

        expect(res.status).toBe(200);
        const guardedBody = guardUpdate.mock.calls[0][1];
        const persistedBody = updateSet.mock.calls[0][0];
        expect(guardedBody).toMatchObject({ metadata: null, references: null, state: null });
        expect(persistedBody).toMatchObject({ metadata: null, references: null, state: null });
    });

    it('leaves omitted optional fields absent (never converts undefined to null)', async () => {
        const guardUpdate = jest.fn();
        const { app, updateSet } = buildAgreementApp({
            custom: stripNullsCustomValidator(),
            guardUpdate,
        });

        const res = await request(app)
            .put('/agreements/1')
            .send(basePayload);

        expect(res.status).toBe(200);
        const guardedBody = guardUpdate.mock.calls[0][1];
        const persistedBody = updateSet.mock.calls[0][0];
        for (const body of [guardedBody, persistedBody]) {
            expect(body).not.toHaveProperty('metadata');
            expect(body).not.toHaveProperty('references');
            expect(body).not.toHaveProperty('state');
            expect(body).not.toHaveProperty('attachments');
        }
    });

    it('never restores unknown keys set to null in raw req.body after Zod strips them', async () => {
        const guardUpdate = jest.fn();
        const { app, updateSet } = buildAgreementApp({
            custom: stripNullsCustomValidator(),
            guardUpdate,
        });

        const res = await request(app)
            .put('/agreements/1')
            .send({
                ...basePayload,
                metadata: null,
                bogus: null,
            });

        expect(res.status).toBe(200);
        const guardedBody = guardUpdate.mock.calls[0][1];
        const persistedBody = updateSet.mock.calls[0][0];
        expect(guardedBody).toHaveProperty('metadata', null);
        expect(persistedBody).toHaveProperty('metadata', null);
        expect(guardedBody).not.toHaveProperty('bogus');
        expect(persistedBody).not.toHaveProperty('bogus');
    });

    it('does not overwrite a non-undefined value returned by validateBody.custom', async () => {
        const custom = jest.fn<any>().mockResolvedValue({
            success: true,
            data: {
                $class: 'org.accordproject.protocol@1.0.0.Agreement',
                ...basePayload,
                metadata: { values: [] as any[] },
            },
        });
        const guardUpdate = jest.fn();
        const { app, updateSet } = buildAgreementApp({ custom, guardUpdate });

        const res = await request(app)
            .put('/agreements/1')
            .send({
                ...basePayload,
                metadata: null,
                references: null,
            });

        expect(res.status).toBe(200);
        const persistedBody = updateSet.mock.calls[0][0] as Record<string, any>;
        expect(persistedBody.metadata).toEqual({ values: [] });
        expect(persistedBody.references).toBeNull();
    });

    it('does not restore raw null keys when no Zod schema is configured', async () => {
        const guardUpdate = jest.fn();
        const { app, updateSet } = buildAgreementApp({
            custom: stripNullsCustomValidator(),
            guardUpdate,
            withSchema: false,
        });

        const res = await request(app)
            .put('/agreements/1')
            .send({
                ...basePayload,
                metadata: null,
                bogus: null,
            });

        expect(res.status).toBe(200);
        const persistedBody = updateSet.mock.calls[0][0];
        expect(persistedBody).not.toHaveProperty('metadata');
        expect(persistedBody).not.toHaveProperty('bogus');
    });
});
