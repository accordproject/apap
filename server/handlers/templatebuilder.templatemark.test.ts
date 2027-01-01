import { describe, it, expect, beforeAll } from '@jest/globals';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { CommonMarkTransformer } from '@accordproject/markdown-common';
import templatesRouter from './templates';
import { extractTemplateForDatabase, grammarFromText, templateFromDatabase } from './templatebuilder';
import { globalErrorHandler } from '../middleware/errorHandler';
import { InvalidPayloadError } from '../services/errors';

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');

const agreementData = {
    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
    clauseId: 'latedelivery-1',
    forceMajeure: false,
    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
    penaltyPercentage: 7.0,
    capPercentage: 2.0,
    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
    fractionalPart: 'days',
    $identifier: 'c88e5ed7-c3e0-4249-a99c-ce9278684ac8',
};

async function draft(row: any) {
    const processor = new TemplateArchiveProcessor(await templateFromDatabase(row));
    return processor.draft(agreementData, 'markdown', {});
}

let textRow: any;
let markRow: any;

beforeAll(async () => {
    const apTemplate = await ApTemplate.fromDirectory(FIXTURE, { offline: true });
    textRow = extractTemplateForDatabase(apTemplate as any, 'test://template/latedelivery', apTemplate.getHash());
    const templateMark = new CommonMarkTransformer().fromMarkdown(textRow.text.templateText);
    markRow = { ...textRow, text: { templateMark } };
}, 60000);

describe('templates given only text.templateMark', () => {
    it('draft the same as the equivalent templateText template', async () => {
        expect(await draft(markRow)).toBe(await draft(textRow));
    }, 60000);

    it('can be registered through POST /templates', async () => {
        const app = express();
        app.use(express.json({ limit: '10mb' }));
        app.use((_req, res, next) => {
            const db: any = {
                insert: () => ({ values: (row: any) => ({ returning: async () => [{ id: 1, ...row }] }) }),
            };
            db.transaction = (cb: any) => cb(db);
            res.locals.db = db;
            next();
        });
        app.use('/templates', templatesRouter);
        app.use(globalErrorHandler);

        const { hash, ...body } = markRow;
        const res = await request(app).post('/templates').send({ ...body, uri: 'test://template/templatemark' });

        expect(res.status).toBe(200);
        expect(res.body.text).toMatchObject({ templateMark: markRow.text.templateMark });
        expect(res.body.text.templateText).toBeUndefined();
    }, 60000);
});

describe('grammarFromText', () => {
    it('turns a CommonMark document back into the same document', () => {
        const cm = new CommonMarkTransformer();
        const doc = cm.fromMarkdown('# Title\n\nSome *text*.');
        expect(cm.fromMarkdown(grammarFromText({ templateMark: doc }))).toEqual(doc);
    });

    it('prefers templateText when both are given', () => {
        const doc = new CommonMarkTransformer().fromMarkdown('from templateMark');
        expect(grammarFromText({ templateText: 'from templateText', templateMark: doc })).toBe('from templateText');
    });

    it('falls back to templateMark when templateText is empty', () => {
        const doc = new CommonMarkTransformer().fromMarkdown('from templateMark');
        expect(grammarFromText({ templateText: '', templateMark: doc })).toBe('from templateMark');
    });

    it.each([[{}], [null], [undefined], [{ templateMark: null }]])('returns an empty grammar for %j', (text) => {
        expect(grammarFromText(text as any)).toBe('');
    });

    it('rejects a templateMark that is not a CommonMark document with a typed 400', () => {
        let thrown: unknown;
        try {
            grammarFromText({ templateMark: { $class: 'not.a.Real@1.0.0.Type' } });
        } catch (err) {
            thrown = err;
        }
        expect(thrown).toBeInstanceOf(InvalidPayloadError);
        expect((thrown as InvalidPayloadError).statusCode).toBe(400);
        expect((thrown as InvalidPayloadError).toJSON()).toMatchObject({
            error: { code: 'INVALID_PAYLOAD', details: { field: 'text.templateMark' } },
        });
    });
});
