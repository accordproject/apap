import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import lcpRouter from './lcp';
import { globalErrorHandler } from '../middleware/errorHandler';

function buildApp() {
    const app = express();
    app.use((req, res, next) => {
        res.locals.db = {};
        next();
    });
    app.use('/', lcpRouter);
    app.use(globalErrorHandler);
    return app;
}

describe('GET /.well-known/legal-context.json', () => {
    beforeEach(() => {
        jest.replaceProperty(process, 'env', { ...process.env });
        delete process.env.APAP_PUBLIC_BASE_URL;
        delete process.env.LCP_TERMS_URL;
        delete process.env.LCP_TERMS_HASH;
        delete process.env.LCP_API_URL;
        delete process.env.LCP_ROOT_AGREEMENT_ID;
    });

    afterEach(() => jest.restoreAllMocks());

    it('404s on an unconfigured server', async () => {
        const app = buildApp();

        const res = await request(app).get('/.well-known/legal-context.json');

        expect(res.status).toBe(404);
    });

    it('serves external terms with CORS even without a public base URL', async () => {
        process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
        const app = buildApp();

        const res = await request(app).get('/.well-known/legal-context.json');

        expect(res.status).toBe(200);
        expect(res.body.terms).toBe('https://terms.example/agreement.md');
        expect(res.headers['access-control-allow-origin']).toBe('*');
    });


    it('returns a server configuration error for an out-of-range root id', async () => {
        process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
        process.env.LCP_ROOT_AGREEMENT_ID = '2147483648';

        const res = await request(buildApp())
            .get('/.well-known/legal-context.json');

        expect(res.status).toBe(500);
        expect(res.body.error).toMatchObject({
            code: 'INVALID_CONFIGURATION',
            message: expect.stringContaining('LCP_ROOT_AGREEMENT_ID'),
        });
    });

    it('requires a public base URL when mirroring a local agreement', async () => {
        process.env.LCP_ROOT_AGREEMENT_ID = '1';
        const res = await request(buildApp()).get('/.well-known/legal-context.json');

        expect(res.status).toBe(500);
        expect(res.body.error).toMatchObject({
            code: 'INVALID_CONFIGURATION',
            message: expect.stringContaining('APAP_PUBLIC_BASE_URL'),
        });
    });

    it('returns INVALID_CONFIGURATION for invalid LCP_TERMS_URL or LCP_TERMS_HASH', async () => {
        process.env.LCP_TERMS_URL = 'http://insecure.example/terms.md';
        const badUrlRes = await request(buildApp()).get('/.well-known/legal-context.json');
        expect(badUrlRes.status).toBe(500);
        expect(badUrlRes.body.error).toMatchObject({
            code: 'INVALID_CONFIGURATION',
            message: expect.stringContaining('LCP_TERMS_URL'),
        });

        process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
        process.env.LCP_TERMS_HASH = 'not-a-hash';
        const badHashRes = await request(buildApp()).get('/.well-known/legal-context.json');
        expect(badHashRes.status).toBe(500);
        expect(badHashRes.body.error).toMatchObject({
            code: 'INVALID_CONFIGURATION',
            message: expect.stringContaining('atrHash'),
        });
    });
});
