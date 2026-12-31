import { it, expect, beforeAll, jest } from '@jest/globals';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { Agreement, Template } from '../db/schema';
import agreementsRouter from './agreements';
import { extractTemplateForDatabase } from './templatebuilder';
import { globalErrorHandler } from '../middleware/errorHandler';

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');

let templateRow: any;

beforeAll(async () => {
    const apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
    templateRow = { id: 1, ...extractTemplateForDatabase(apTemplate as any, 'test://template/latedelivery', apTemplate.getHash()) };
}, 60000);

it('POST /agreements/:id/trigger reports the generic Request as an error and keeps state', async () => {
    const agreement = {
        id: 7,
        uri: 'test://agreement/7',
        data: {},
        template: 'resource:org.accordproject.protocol@1.0.0.Template#test%3A%2F%2Ftemplate%2Flatedelivery',
        templateHash: null as string | null,
        state: { count: 3 },
        agreementStatus: 'DRAFT',
    };
    const transaction = jest.fn();
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
        res.locals.db = {
            select: () => ({
                from: (table: unknown) => ({
                    where: () => ({
                        limit: async () => (table === Agreement ? [agreement] : table === Template ? [templateRow] : []),
                    }),
                }),
            }),
            transaction,
        };
        next();
    });
    app.use('/agreements', agreementsRouter);
    app.use(globalErrorHandler);

    const res = await request(app)
        .post('/agreements/7/trigger')
        .send({ $class: 'org.accordproject.runtime@0.2.0.Request' });

    expect(res.status).toBe(200);
    expect(res.body.isError).toBe(true);
    expect(res.body.errorMessage).toContain('is a base request type');
    expect(res.body.errorMessage).toContain('io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest');
    expect(transaction).not.toHaveBeenCalled();
}, 60000);
