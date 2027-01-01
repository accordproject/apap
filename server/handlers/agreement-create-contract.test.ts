import fs from 'fs';
import path from 'path';
import express from 'express';
import OpenAPIBackend from 'openapi-backend';
import request from 'supertest';
import agreementsRouter from './agreements';
import { globalErrorHandler } from '../middleware/errorHandler';
import { InvalidPayloadError } from '../services/errors';

const agreement = {
    uri: 'apap://agreement-create-contract',
    template: 'ap://fixture',
    agreementStatus: 'DRAFT',
    data: { amount: 10 },
};

describe('POST /agreements OpenAPI contract', () => {
    const definition = JSON.parse(fs.readFileSync(path.join(__dirname, '../../openapi.json'), 'utf8'));
    const operations = definition.paths['/agreements'];
    const api = new OpenAPIBackend({
        definition: { ...definition, paths: { '/agreements': operations } },
        coerceTypes: false,
        quick: true,
    });
    const db = {
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        returning: jest.fn(),
    };
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
        res.locals.db = db;
        next();
    });
    app.use('/agreements', agreementsRouter);
    app.use(globalErrorHandler);

    beforeAll(async () => { await api.init(); });
    beforeEach(() => jest.clearAllMocks());

    it('describes create alongside the existing agreement list', () => {
        expect(operations.get.operationId).toBe('listAgreements');
        expect(Object.keys(operations.post.responses)).toEqual(['200', '400', '409']);
    });

    it.each([
        ['direct objects', { state: { count: 1 } }, true],
        ['serialized objects', { data: '{"amount":10}', state: '{"count":1}' }, true],
        ['omitted state', {}, true],
        ['null state', { state: null }, true],
        ['null metadata', { metadata: null }, true],
        ['incomplete metadata', { metadata: {} }, false],
        ['string metadata', { metadata: 'invalid' }, false],
        ['empty data text', { data: '' }, false],
        ['empty state text', { state: '' }, false],
        ['array data', { data: [] }, false],
        ['number data', { data: 17 }, false],
        ['boolean data', { data: true }, false],
        ['null data', { data: null }, false],
        ['array state', { state: [] }, false],
    ])('describes %s', (_label, input, valid) => {
        const result = api.validateRequest({
            method: 'POST',
            path: '/agreements',
            headers: { 'content-type': 'application/json' },
            body: { ...agreement, ...input },
        }, 'createAgreement');
        expect(result.valid).toBe(valid);
    });

    it('describes the actual Concerto response from a successful create', async () => {
        const state = { count: 1 };
        db.returning.mockResolvedValueOnce([{
            ...agreement, state, id: 31, templateHash: null, signatures: null,
        }]);

        const response = await request(app).post('/agreements').send({ ...agreement, state });
        expect(response.status).toBe(200);
        expect(response.body).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Agreement',
            $identifier: agreement.uri,
            uri: agreement.uri,
            template: expect.any(String),
            agreementStatus: agreement.agreementStatus,
            data: JSON.stringify(agreement.data),
            state: JSON.stringify(state),
        });
        expect(api.validateResponse(response.body, 'createAgreement', 200).valid).toBe(true);
    });

    it('describes JSON parsing and agreement field validation errors', async () => {
        const parserError = await request(app).post('/agreements').type('json').send('{');
        expect(parserError.status).toBe(400);
        expect(api.validateResponse(parserError.body, 'createAgreement', 400).valid).toBe(true);

        const schemaError = await request(app).post('/agreements').send({});
        expect(schemaError.status).toBe(400);
        expect(api.validateResponse(schemaError.body, 'createAgreement', 400).valid).toBe(true);

        const validationError = await request(app).post('/agreements').send({ ...agreement, data: '[]' });
        expect(validationError.status).toBe(400);
        expect(api.validateResponse(validationError.body, 'createAgreement', 400).valid).toBe(true);
        expect(db.insert).not.toHaveBeenCalled();
    });

    it('describes a typed 400 that reaches the global error handler', async () => {
        db.returning.mockRejectedValueOnce(new InvalidPayloadError('Invalid agreement payload'));

        const response = await request(app).post('/agreements').send(agreement);
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ error: { code: 'INVALID_PAYLOAD' } });
        expect(api.validateResponse(response.body, 'createAgreement', 400).valid).toBe(true);
    });

    it('describes the duplicate-URI conflict returned by the route', async () => {
        db.returning.mockRejectedValueOnce({ code: '23505' });

        const response = await request(app).post('/agreements').send(agreement);
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
            error: { code: 'DUPLICATE_RESOURCE', details: { resourceType: 'Agreement' } },
        });
        expect(api.validateResponse(response.body, 'createAgreement', 409).valid).toBe(true);
    });
});
