import { describe, it, expect, beforeAll } from '@jest/globals';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { Agreement, Template } from '../db/schema';
import agreementsRouter from './agreements';
import { extractTemplateForDatabase } from './templatebuilder';
import { globalErrorHandler } from '../middleware/errorHandler';

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
const REQUEST = 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest';

let templateRow: any;

beforeAll(async () => {
    const apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
    templateRow = { id: 1, ...extractTemplateForDatabase(apTemplate as any, 'test://template/latedelivery', apTemplate.getHash()) };
}, 60000);

function appWith(agreements: any[]) {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
        res.locals.db = {
            select: () => ({
                from: (table: unknown) => ({
                    where: () => ({
                        limit: async () => (table === Agreement ? agreements : table === Template ? [templateRow] : []),
                    }),
                }),
            }),
        };
        next();
    });
    app.use('/agreements', agreementsRouter);
    app.use(globalErrorHandler);
    return app;
}

const agreement = {
    id: 7,
    uri: 'test://agreement/7',
    data: {},
    template: 'resource:org.accordproject.protocol@1.0.0.Template#test%3A%2F%2Ftemplate%2Flatedelivery',
    templateHash: null as string | null,
    agreementStatus: 'DRAFT',
};

describe('GET /agreements/:id/trigger-schema', () => {
    it('returns the request schemas for the agreement', async () => {
        const res = await request(appWith([agreement])).get('/agreements/7/trigger-schema');

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/application\/json/);
        expect(res.body.agreementId).toBe(7);
        expect(res.body.requestTypes).toEqual([REQUEST]);
        expect(res.body.schema.definitions[REQUEST].required).toEqual(['$class', 'forceMajeure', 'agreedDelivery', 'goodsValue']);
    }, 60000);

    it('returns 404 for an unknown agreement', async () => {
        const res = await request(appWith([])).get('/agreements/404/trigger-schema');
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('AGREEMENT_NOT_FOUND');
    });

    it('accepts the agreement URI, percent-encoded, like trigger and convert', async () => {
        const res = await request(appWith([agreement])).get(`/agreements/${encodeURIComponent(agreement.uri)}/trigger-schema`);

        expect(res.status).toBe(200);
        expect(res.body.agreementId).toBe(7);
        expect(res.body.requestTypes).toEqual([REQUEST]);
    }, 60000);

    it('returns 404 for a URI that matches no agreement', async () => {
        const res = await request(appWith([])).get(`/agreements/${encodeURIComponent('test://agreement/missing')}/trigger-schema`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('AGREEMENT_NOT_FOUND');
    });

    it.each(['abc', '0', '1.5', '2147483648'])('returns 400 for the invalid id %s', async (id) => {
        const res = await request(appWith([agreement])).get(`/agreements/${id}/trigger-schema`);
        expect(res.status).toBe(400);
    });
});
