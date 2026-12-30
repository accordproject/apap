
import express from 'express';
import request from 'supertest';
import { createReadinessHandler } from './readiness';

function buildApp(checkDatabase: () => Promise<unknown>) {
    const app = express();
    app.get('/ready', createReadinessHandler(checkDatabase));
    return app;
}

describe('GET /ready', () => {
    it('returns 200 when the database probe succeeds', async () => {
        const checkDatabase = jest.fn().mockResolvedValue([{ '?column?': 1 }]);

        const response = await request(buildApp(checkDatabase)).get('/ready');

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ status: 'ready' });
        expect(checkDatabase).toHaveBeenCalledTimes(1);
    });

    it('returns 503 when the database probe fails', async () => {
        const checkDatabase = jest.fn().mockRejectedValue(
            new Error('Database connection refused'),
        );

        const response = await request(buildApp(checkDatabase)).get('/ready');

        expect(response.status).toBe(503);
        expect(response.body).toEqual({ status: 'not_ready' });
        expect(JSON.stringify(response.body)).not.toContain('Database connection refused');
    });
});
