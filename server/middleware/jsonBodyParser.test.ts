import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { jsonRpcParseErrorHandler, restJsonBodyParser } from './jsonBodyParser';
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

    it.each([
        path.resolve(__dirname, '../../proxy/nginx.conf'),
        path.resolve(__dirname, '../nginx.conf'),
    ])('keeps nginx client_max_body_size aligned with the 10 MB REST limit in %s', (configPath) => {
        const nginxConfig = fs.readFileSync(configPath, 'utf8');
        expect(nginxConfig).toMatch(/^\s*client_max_body_size\s+10m;/m);
    });
});

describe('jsonRpcParseErrorHandler', () => {
    // Mirrors index.ts: the shared REST parser runs before the /mcp route.
    function buildJsonRpcApp() {
        const app = express();
        app.use(restJsonBodyParser);
        app.use('/mcp', jsonRpcParseErrorHandler);
        app.post(['/mcp', '/agreements'], (req, res) => {
            res.json(req.body);
        });
        app.use(globalErrorHandler);
        return app;
    }

    let errorLog: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        errorLog.mockRestore();
    });

    it.each(['{"jsonrpc":"2.0","id":1,', '{bad', 'not json'])('answers %p with a JSON-RPC parse error', async (body) => {
        const response = await request(buildJsonRpcApp())
            .post('/mcp')
            .set('Content-Type', 'application/json')
            .send(body);

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Invalid JSON payload.' },
        });
    });

    it('passes a valid body through', async () => {
        const body = { jsonrpc: '2.0', id: 1, method: 'ping' };
        const response = await request(buildJsonRpcApp()).post('/mcp').send(body);

        expect(response.status).toBe(200);
        expect(response.body).toEqual(body);
    });

    it('leaves other body parser errors to the global error handler', async () => {
        const response = await request(buildJsonRpcApp())
            .post('/mcp')
            .send({ data: 'x'.repeat(10 * 1024 * 1024) });

        expect(response.status).toBe(413);
        expect(response.body).toEqual({ error: 'request entity too large' });
    });

    it('keeps the REST error shape on REST routes', async () => {
        const response = await request(buildJsonRpcApp())
            .post('/agreements')
            .set('Content-Type', 'application/json')
            .send('{bad');

        expect(response.status).toBe(400);
        expect(response.body).toEqual({ error: expect.any(String) });
    });
});
