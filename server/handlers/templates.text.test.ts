/*
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { CommonMarkTransformer } from '@accordproject/markdown-common';
import templatesRouter from './templates';
import { extractTemplateForDatabase } from './templatebuilder';
import { globalErrorHandler } from '../middleware/errorHandler';

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');

describe('POST /templates checks the template text against its model', () => {
    let validBody: any;
    let app: express.Application;
    const insert = jest.fn();

    beforeAll(async () => {
        const apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
        const { hash, ...row } = extractTemplateForDatabase(apTemplate as any, 'test://template/text', apTemplate.getHash());
        validBody = row;
    }, 60000);

    beforeEach(() => {
        insert.mockReset();
        insert.mockImplementation(() => ({
            values: (row: any) => ({ returning: async () => [{ id: 1, ...row }] }),
        }));
        app = express();
        app.use(express.json({ limit: '10mb' }));
        app.use((_req, res, next) => {
            res.locals.db = { insert };
            next();
        });
        app.use('/templates', templatesRouter);
        app.use(globalErrorHandler);
    });

    const post = (text: any) => request(app).post('/templates').send({ ...validBody, text });

    it('accepts text whose fields are all in the model', async () => {
        const res = await post(validBody.text);

        expect(res.status).toBe(200);
        expect(insert).toHaveBeenCalledTimes(1);
    }, 60000);

    it.each([
        ['a variable', 'Penalty: {{penaltyPercentge}}%', 'penaltyPercentge'],
        ['an #if condition', '{{#if forceMajeur}}excused{{/if}}', 'forceMajeur'],
    ])('rejects %s that is not in the model without storing the template', async (_label, templateText, field) => {
        const res = await post({ templateText });

        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({
            code: 'INVALID_PAYLOAD',
            details: { reason: expect.stringContaining(field) },
        });
        expect(insert).not.toHaveBeenCalled();
    }, 60000);

    it('rejects an unknown field given through templateMark', async () => {
        const templateMark = new CommonMarkTransformer().fromMarkdown('Penalty: {{penaltyPercentge}}%');
        const res = await post({ templateMark });

        expect(res.status).toBe(400);
        expect(res.body.error.details.reason).toContain('penaltyPercentge');
        expect(insert).not.toHaveBeenCalled();
    }, 60000);

    it('still lets PUT resend a stored template whose text does not match', async () => {
        const stored = { id: 1, hash: null, ...validBody, text: { templateText: 'Penalty: {{penaltyPercentge}}%' } };
        const db: any = {};
        for (const method of ['select', 'from', 'where', 'for', 'update', 'set']) db[method] = () => db;
        db.limit = async () => [stored];
        db.returning = async () => [stored];
        db.transaction = (run: any) => run(db);
        const putApp = express();
        putApp.use(express.json({ limit: '10mb' }));
        putApp.use((_req, res, next) => {
            res.locals.db = db;
            next();
        });
        putApp.use('/templates', templatesRouter);
        putApp.use(globalErrorHandler);
        const { id, hash, ...body } = stored;

        const same = await request(putApp).put('/templates/1').send(body);
        expect(same.status).toBe(200);

        const changed = await request(putApp).put('/templates/1').send({ ...body, description: 'changed' });
        expect(changed.status).toBe(409);
        expect(changed.body.error.code).toBe('TEMPLATE_IMMUTABLE');
    }, 60000);

    it('accepts text that uses no fields', async () => {
        const res = await post({ templateText: 'No variables here.' });

        expect(res.status).toBe(200);
    }, 60000);
});
