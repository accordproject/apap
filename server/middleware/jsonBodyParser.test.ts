import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { restJsonBodyParser } from './jsonBodyParser';
import { globalErrorHandler } from './errorHandler';

function buildApp() {
    const app = express();
    app.use(restJsonBodyParser);
    app.post('/echo', (req, res) => {
        res.json({ length: req.body.data.length });
    });
    app.use(globalErrorHandler);
    return app;
}

describe('restJsonBodyParser', () => {
    let errorLog: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        errorLog.mockRestore();
    });

    it('accepts a JSON body larger than the Express 100 KiB default', async () => {
        const data = 'x'.repeat(120 * 1024);
        const response = await request(buildApp()).post('/echo').send({ data });

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ length: data.length });
    });

    it('rejects a JSON body over the 10 MB limit with 413', async () => {
        const response = await request(buildApp())
            .post('/echo')
            .send({ data: 'x'.repeat(10 * 1024 * 1024) });

        expect(response.status).toBe(413);
        expect(response.body).toEqual({ error: 'request entity too large' });
    });
});
