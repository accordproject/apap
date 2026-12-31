import request from 'supertest';
import express from 'express';
import sharedModelsRouter from './sharedmodels';
import { sharedModelToConcerto, templateToConcerto } from './concertoSerialization';
import type { Template } from '../db/schema';

describe('sharedModelToConcerto', () => {
    const protocol = 'org.accordproject.protocol@1.0.0';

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

    it('fills missing legacy CtoFile discriminators without mutating the row', () => {
        const ctoFile = {
            filename: 'legacy.cto',
            contents: 'namespace example@1.0.0\nconcept Legacy { o String name }',
        };
        const taggedCtoFile = {
            $class: protocol + '.CtoFile',
            filename: 'tagged.cto',
            contents: 'namespace types@1.0.0\nconcept Extra {}',
        };
        const row = {
            id: 1,
            uri: 'apap://sharedmodels/1',
            model: {
                $class: protocol + '.CtoModel',
                ctoFiles: [ctoFile, taggedCtoFile],
            },
        };
        const original = JSON.parse(JSON.stringify(row));

        const payload = sharedModelToConcerto(row as any);

        expect(payload).toEqual({
            $class: protocol + '.SharedModel',
            $identifier: row.uri,
            uri: row.uri,
            model: {
                $class: protocol + '.CtoModel',
                ctoFiles: [{ ...ctoFile, $class: protocol + '.CtoFile' }, taggedCtoFile],
            },
        });
        expect((payload.model as any).ctoFiles[1]).toBe(taggedCtoFile);
        expect(row).toStrictEqual(original);
        expect(row.model.ctoFiles[0]).toBe(ctoFile);
    });

    it('leaves JsonModel, missing and non-array ctoFiles models untouched', () => {
        const jsonModel = {
            $class: protocol + '.JsonModel',
            model: { $class: 'concerto.metamodel@0.4.0.Model', namespace: 'example@1.0.0' },
        };
        const nonArrayCtoFiles = {
            $class: protocol + '.CtoModel',
            ctoFiles: { filename: 'legacy.cto', contents: 'namespace example@1.0.0' },
        };
        const missingCtoFiles = { $class: protocol + '.CtoModel' };

        for (const model of [jsonModel, nonArrayCtoFiles, missingCtoFiles]) {
            const payload = sharedModelToConcerto({
                id: 1,
                uri: 'apap://sharedmodels/1',
                model,
            } as any);
            expect(payload.model).toBe(model);
        }

        const payloadWithNullModel = sharedModelToConcerto({
            id: 1,
            uri: 'apap://sharedmodels/1',
            model: null,
        } as any);
        expect(payloadWithNullModel.model).toBeNull();
    });
});

describe('templateToConcerto', () => {
    const protocol = 'org.accordproject.protocol@1.0.0';
    const metadata = { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' };
    const typeName = 'example@1.0.0.TemplateModel';
    const templateText = 'Example';
    const taggedRow: typeof Template.$inferSelect = {
        id: 7,
        uri: 'apap://templates/example',
        hash: null,
        author: 'Accord Project',
        displayName: null,
        version: '1.0.0',
        description: null,
        license: 'Apache-2.0',
        keywords: null,
        logo: null,
        logic: null,
        sampleRequest: null,
        metadata: { $class: protocol + '.TemplateMetadata', ...metadata },
        templateModel: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
            typeName,
            model: { $class: 'org.accordproject.protocol@1.0.0.JsonModel' },
        },
        text: { $class: 'org.accordproject.protocol@1.0.0.Text', templateText },
    };

    it('preserves tagged concepts and omits absent optional fields', () => {
        const row = taggedRow;

        expect(templateToConcerto(row)).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            $identifier: row.uri,
            uri: row.uri,
            author: row.author,
            version: row.version,
            license: row.license,
            metadata: row.metadata,
            templateModel: row.templateModel,
            text: row.text,
        });
    });

    it('fills missing legacy archive discriminators without mutating the row', () => {
        const ctoFile = {
            filename: 'example.cto',
            contents: 'namespace example@1.0.0\nconcept TemplateModel { o String name }',
        };
        const taggedCtoFile = {
            $class: protocol + '.CtoFile',
            filename: 'types.cto',
            contents: 'namespace types@1.0.0\nconcept Extra {}',
        };
        const code = {
            id: 'logic/logic.ts',
            type: 'TYPESCRIPT',
            encoding: 'PLAIN_TEXT',
            value: 'export {};',
        };
        const taggedCode = { ...code, id: 'logic/helpers.ts', $class: protocol + '.Code' };
        const stateType = 'example@1.0.0.State';
        const sampleRequest = '{"name":"Ada"}';
        const row = {
            ...taggedRow,
            metadata,
            templateModel: {
                typeName,
                model: {
                    $class: protocol + '.CtoModel',
                    ctoFiles: [ctoFile, taggedCtoFile],
                },
            },
            text: { templateText },
            logo: { base64: 'aGk=', mimeType: 'text/plain' },
            logic: { stateType, codes: [code, taggedCode] },
            sampleRequest,
        };
        const original = JSON.parse(JSON.stringify(row));

        expect(templateToConcerto(row)).toMatchObject({
            metadata: { ...metadata, $class: protocol + '.TemplateMetadata' },
            templateModel: {
                $class: protocol + '.TemplateModel',
                typeName: row.templateModel.typeName,
                model: {
                    $class: protocol + '.CtoModel',
                    ctoFiles: [{ ...ctoFile, $class: protocol + '.CtoFile' }, taggedCtoFile],
                },
            },
            text: { ...row.text, $class: protocol + '.Text' },
            logo: { ...row.logo, $class: protocol + '.Blob' },
            logic: {
                $class: protocol + '.Logic',
                stateType,
                codes: [{ ...code, $class: protocol + '.Code' }, taggedCode],
            },
            sampleRequest,
        });
        expect(templateToConcerto({ ...row, sampleRequest: { name: 'Ada' } }).sampleRequest).toBe(sampleRequest);
        expect(row).toStrictEqual(original);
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
