import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ModelManager } from '@accordproject/concerto-core';
import express from 'express';
import OpenAPIBackend from 'openapi-backend';
import request from 'supertest';
import agreementsRouter from './agreements';
import * as validation from './concertovalidation';
import { globalErrorHandler } from '../middleware/errorHandler';

const agreement = {
    $class: 'org.accordproject.protocol@1.0.0.Agreement',
    uri: 'apap://agreement-serialization-test',
    template: 'resource:org.accordproject.protocol@1.0.0.Template#fixture',
    agreementStatus: 'DRAFT',
    data: { $class: 'org.test@1.0.0.TemplateModel', amount: 10 },
};

const stored: Record<string, unknown> = {
    id: 1,
    uri: agreement.uri,
    template: agreement.template,
    agreementStatus: agreement.agreementStatus,
    data: agreement.data,
    templateHash: null,
    state: null,
    agreementParties: null,
    signatures: null,
    historyEntries: null,
    attachments: null,
    references: null,
    metadata: null,
};

describe('POST /agreements data serialization', () => {
    const route = express();
    const db = {
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([stored]),
    };

    beforeAll(() => {
        // Exercise the real scalar validation without fetching remote protocol models.
        const manager = new ModelManager({ addMetamodel: true });
        manager.addCTOModel(`namespace org.accordproject.protocol@1.0.0
scalar JSON extends String
concept KeyValue { o String key o String value }
concept Metadata { o KeyValue[] values }
concept Agreement {
    o String uri
    o String template
    o String agreementStatus
    o JSON data
    o JSON state optional
    o String[] agreementParties optional
    o String[] signatures optional
    o String[] historyEntries optional
    o String[] attachments optional
    o String[] references optional
    o Metadata metadata optional
}`, 'agreement.cto');
        const validate = validation.concertoValidation;
        jest.spyOn(ModelManager.prototype, 'updateExternalModels').mockResolvedValue(undefined);
        jest.spyOn(validation, 'concertoValidation').mockImplementation((type, body) => validate(type, body, manager));

        route.use(express.json());
        route.use((_req, res, next) => {
            res.locals.db = db;
            next();
        });
        route.use('/agreements', agreementsRouter);
        route.use(globalErrorHandler);
    });

    beforeEach(() => jest.clearAllMocks());
    afterAll(() => jest.restoreAllMocks());

    it.each([
        ['omitted state', {}],
        ['null state', { state: null }],
    ])('persists object and serialized input equivalently with %s', async (_label, state) => {
        for (const data of [agreement.data, JSON.stringify(agreement.data)]) {
            const response = await request(route).post('/agreements').send({ ...agreement, ...state, data });
            expect(response.status).toBe(200);
        }
        const [objectWrite, serializedWrite] = db.values.mock.calls.map(([value]) => value);
        expect(objectWrite).toEqual(expect.objectContaining({ data: JSON.stringify(agreement.data), ...state }));
        expect('state' in objectWrite).toBe('state' in state);
        expect(serializedWrite).toEqual(objectWrite);
    });

    it.each([
        ['malformed JSON', '{', 'data must be valid JSON'],
        ['array', '[]', 'data must encode a JSON object'],
        ['number', '17', 'data must encode a JSON object'],
        ['boolean', 'true', 'data must encode a JSON object'],
        ['null', 'null', 'data must encode a JSON object'],
        ['double-encoded object', JSON.stringify(JSON.stringify(agreement.data)), 'data must encode a JSON object'],
    ])('rejects serialized %s before validation or insertion', async (_label, data, message) => {
        const response = await request(route).post('/agreements').send({ ...agreement, data });
        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: 'Invalid request body', details: [{ path: ['data'], message }] });
        expect(validation.concertoValidation).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
    });

    it('publishes supported create inputs and the REST success and 400 response shapes', async () => {
        const definition = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../openapi.json'), 'utf8'));
        const operations = definition.paths['/agreements'];
        const api = new OpenAPIBackend({
            definition: { ...definition, paths: { '/agreements': operations } },
            coerceTypes: false,
            quick: true,
        });
        await api.init();

        const { $class, ...untagged } = agreement;
        const nullable: Record<string, null> = {
            state: null, agreementParties: null, signatures: null, historyEntries: null,
            attachments: null, references: null, metadata: null,
        };
        const metadata = { values: [{ key: 'source', value: 'test' }] };
        const validateRequest = (body: unknown) => api.validateRequest({
            method: 'POST', path: '/agreements', headers: { 'content-type': 'application/json' }, body,
        }, 'createAgreement');

        const state = { count: 1 };
        const concertoResult = {
            $class,
            $identifier: agreement.uri,
            uri: agreement.uri,
            data: JSON.stringify(agreement.data),
            template: agreement.template,
            agreementStatus: agreement.agreementStatus,
        };
        for (const { body, row, expected } of [
            { body: { ...untagged, ...nullable }, row: stored, expected: concertoResult },
            {
                body: { ...agreement, data: JSON.stringify(agreement.data), metadata, state },
                row: { ...stored, metadata, state },
                expected: { ...concertoResult, metadata, state: JSON.stringify(state) },
            },
        ]) {
            expect(validateRequest(body)).toMatchObject({ valid: true });
            db.returning.mockResolvedValueOnce([row]);
            const response = await request(route).post('/agreements').send(body);
            expect(response.status).toBe(200);
            expect(response.body).toEqual(expected);
            expect(api.validateResponse(response.body, 'createAgreement', 200)).toMatchObject({ valid: true });
        }
        const invalidResponses: Record<string, unknown>[] = [
            { ...concertoResult, id: 1 },
            { ...concertoResult, templateHash: null },
            { ...concertoResult, data: agreement.data },
            { ...concertoResult, state: null },
            { ...concertoResult, metadata: null },
            { ...concertoResult, metadata: {} },
        ];
        for (const invalidResponse of invalidResponses) {
            expect(api.validateResponse(invalidResponse, 'createAgreement', 200)).toMatchObject({ valid: false });
        }

        // The database mock returns the same shapes observed in the PostgreSQL probe.
        // Check the insert payload separately from the returned row's schema.
        for (const data of [[], [1, false], 7, -7, true]) {
            const body = { ...agreement, data };
            expect(validateRequest(body)).toMatchObject({ valid: true });
            db.returning.mockResolvedValueOnce([{ ...stored, data }]);
            const response = await request(route).post('/agreements').send(body);
            expect(response.status).toBe(200);
            expect(db.values).toHaveBeenLastCalledWith(expect.objectContaining({ data: JSON.stringify(data) }));
            expect(response.body).toEqual({ ...concertoResult, data: JSON.stringify(data) });
            expect(api.validateResponse(response.body, 'createAgreement', 200)).toMatchObject({ valid: true });
        }

        db.insert.mockClear();
        for (const data of [0, false, null]) {
            const body = { ...agreement, data };
            expect(validateRequest(body)).toMatchObject({ valid: false });
            expect(api.validateResponse({ ...concertoResult, data }, 'createAgreement', 200)).toMatchObject({ valid: false });
            const response = await request(route).post('/agreements').send(body);
            expect(response.status).toBe(400);
            expect(api.validateResponse(response.body, 'createAgreement', 400)).toMatchObject({ valid: true });
        }
        expect(db.insert).not.toHaveBeenCalled();

        const invalid = await request(route).post('/agreements').send({ ...agreement, data: '{' });
        expect(invalid.status).toBe(400);
        expect(api.validateResponse(invalid.body, 'createAgreement', 400)).toMatchObject({ valid: true });
        const malformedBody = await request(route).post('/agreements').type('json').send('{');
        expect(malformedBody.status).toBe(400);
        expect(malformedBody.body).toEqual({ error: expect.any(String) });
        expect(api.validateResponse(malformedBody.body, 'createAgreement', 400)).toMatchObject({ valid: true });
    });
});

it('generates the create override without replacing the existing agreement list operation', () => {
    const root = path.resolve(__dirname, '../..');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apap-agreement-merge-'));
    try {
        const get = { operationId: 'listAgreements', responses: { 200: { description: 'Agreement list' } } };
        const parameters = [{ name: 'limit', in: 'query', schema: { type: 'integer' } }];
        const post = { operationId: 'createAgreement', responses: { 201: { description: 'Created' } } };
        const fragment = JSON.parse(fs.readFileSync(path.join(root, 'openapi-extra-paths.json'), 'utf8'));
        const create = fragment.paths['/agreements'].post;
        const convertPath = '/agreements/{agreementId}/convert/{format}';
        fs.mkdirSync(path.join(work, 'output'));
        fs.writeFileSync(path.join(work, 'output/openapi.json'), JSON.stringify({
            info: {},
            components: { schemas: { Existing: { type: 'object' } } },
            paths: {
                '/agreements': { summary: 'Agreement collection', parameters, get, post },
                [convertPath]: { summary: 'Generated summary', parameters },
            },
        }));
        fs.copyFileSync(path.join(root, 'openapi-extra-paths.json'), path.join(work, 'openapi-extra-paths.json'));
        execFileSync(process.execPath, [path.join(root, 'merge.js')], { cwd: work });
        const merged = JSON.parse(fs.readFileSync(path.join(work, 'openapi.json'), 'utf8'));
        expect(merged.paths['/agreements']).toEqual({ summary: 'Agreement collection', parameters, get, post: create });
        expect(merged.paths[convertPath]).toEqual(fragment.paths[convertPath]);
        expect(merged.components.schemas).toEqual({ Existing: { type: 'object' }, ...fragment.components.schemas });
    } finally {
        for (const file of ['openapi.json', 'openapi-extra-paths.json', 'output/openapi.json']) {
            const target = path.join(work, file);
            if (fs.existsSync(target)) fs.unlinkSync(target);
        }
        fs.rmdirSync(path.join(work, 'output'));
        fs.rmdirSync(work);
    }
});
