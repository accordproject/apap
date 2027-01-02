/*
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import templatesRouter from './templates';
import { globalErrorHandler } from '../middleware/errorHandler';

const ARCHIVE_MODELS = '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.';
const modelFixtures = new Map([
    ['https://models.accordproject.org/concerto/metamodel@0.4.0.cto', 'metamodel@0.4.0.cto'],
    ['https://models.accordproject.org/markdown/commonmark@0.5.0.cto', 'commonmark@0.5.0.cto'],
    ['https://models.accordproject.org/accordproject/party@0.2.0.cto', 'party@0.2.0.cto'],
    ['https://models.accordproject.org/accordproject/contract@0.2.0.cto', `${ARCHIVE_MODELS}accordproject.contract@0.2.0.cto`],
    ['https://models.accordproject.org/accordproject/runtime@0.2.0.cto', `${ARCHIVE_MODELS}accordproject.runtime@0.2.0.cto`],
    ['https://models.accordproject.org/time@0.3.0.cto', `${ARCHIVE_MODELS}time@0.3.0.cto`],
]);

describe('server/README.md examples', () => {
    beforeAll(() => {
        jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = input instanceof Request ? input.url : String(input);
            const fixture = modelFixtures.get(url);
            if (!fixture) {
                throw new Error(`Missing local Concerto model fixture for ${url}`);
            }
            return new Response(fs.readFileSync(path.join(__dirname, '../test/mcp-models', fixture), 'utf8'));
        });
    });

    afterAll(() => {
        jest.restoreAllMocks();
    });

    it('POST /templates accepts the "Creating a Template" request', async () => {
        const readme = fs.readFileSync(path.join(__dirname, '../README.md'), 'utf8');
        const example = /## Creating a Template\s+```bash[^`]*?--data '(\{[\s\S]*?\n\})'/.exec(readme);
        expect(example).not.toBeNull();

        const app = express();
        app.use(express.json({ limit: '10mb' }));
        app.use((_req, res, next) => {
            res.locals.db = {
                insert: () => ({ values: (row: any) => ({ returning: async () => [{ id: 1, ...row }] }) }),
            };
            next();
        });
        app.use('/templates', templatesRouter);
        app.use(globalErrorHandler);

        const res = await request(app).post('/templates').send(JSON.parse(example![1]));

        // `details` carries the server's reason, so a failure names what is wrong in the README.
        expect({ status: res.status, details: res.body.details }).toEqual({ status: 200 });
    }, 60000);
});
