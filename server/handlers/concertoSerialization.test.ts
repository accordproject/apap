import request from 'supertest';
import express from 'express';
import sharedModelsRouter from './sharedmodels';
import { sharedModelToConcerto } from './concertoSerialization';

describe('sharedModelToConcerto', () => {
    it('stamps the required $class and preserves the model structure', () => {
        const model = { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] as string[] };
        const payload = sharedModelToConcerto({
            id: 1,
            uri: 'apap://sharedmodels/1',
            model,
        } as any);

        expect(payload).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.SharedModel',
            $identifier: 'apap://sharedmodels/1',
            uri: 'apap://sharedmodels/1',
            model,
        });
    });
});

describe('GET /sharedmodels/:id', () => {
    it('serves a Concerto SharedModel instead of the DB row', async () => {
        const row = {
            id: 1,
            uri: 'apap://sharedmodels/1',
            model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] as string[] },
        };
        const chain: any = {
            select: () => chain,
            from: () => chain,
            where: () => chain,
            limit: () => Promise.resolve([row]),
        };
        const app = express();
        app.use((_req, res, next) => {
            res.locals.db = chain;
            next();
        });
        app.use('/sharedmodels', sharedModelsRouter);

        const res = await request(app).get('/sharedmodels/1');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.SharedModel',
            $identifier: row.uri,
            uri: row.uri,
            model: row.model,
        });
    });
});
