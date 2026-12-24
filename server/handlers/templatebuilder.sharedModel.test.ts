/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { describe, it, expect, beforeAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import templatesRouter, { normalizeTemplateBodyReferences } from './templates';
import agreementsRouter from './agreements';
import { templateFromDatabase } from './templatebuilder';
import { SharedModel, Template, Agreement } from '../db/schema';
import { globalErrorHandler } from '../middleware/errorHandler';
import { createLegacyPolicyContext } from '../services/policy';
import { InvalidPayloadError, ValidationError } from '../services/errors';
import {
    SHARED_MODEL_RELATIONSHIP_PREFIX,
    normalizeSharedModelReference,
    sharedModelUriCandidates,
    templateNeedsSharedModel,
} from '../services/templateUri';

jest.setTimeout(60000);

const FIXTURE = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
const INLINE_CTO = 'namespace org.example@1.0.0\n@template\nconcept Clause { o Double amount }';
const dialect = new PgDialect();

function createMockDb(seed: { sharedModels?: any[]; templates?: any[]; agreements?: any[] } = {}) {
    const tables = {
        sharedModels: [...(seed.sharedModels ?? [])],
        templates: [...(seed.templates ?? [])],
        agreements: [...(seed.agreements ?? [])],
    };
    const rowsFor = (t: unknown) =>
        t === SharedModel ? tables.sharedModels : t === Template ? tables.templates : t === Agreement ? tables.agreements : [];
    const match = (rows: any[], cond?: SQL) => {
        if (!cond) return rows;
        const { sql, params } = dialect.sqlToQuery(cond);
        if (sql.includes('"id"')) return rows.filter((r) => params.includes(r.id));
        return rows.filter((r) => params.includes(r.uri) || (r.hash && params.includes(r.hash)));
    };

    const db: any = {
        tables,
        select: () => {
            let tbl: unknown;
            let cond: SQL | undefined;
            const chain: any = {
                from: (t: unknown) => { tbl = t; return chain; },
                where: (c?: SQL) => { cond = c; return chain; },
                for: () => chain,
                limit: async (n: number) => match(rowsFor(tbl), cond).slice(0, n),
            };
            return chain;
        },
        insert: (t: unknown) => ({
            values: (data: any) => ({
                returning: async () => {
                    const row = { id: rowsFor(t).length + 1, ...data };
                    rowsFor(t).push(row);
                    return [row];
                },
            }),
        }),
        update: (t: unknown) => ({
            set: (u: any) => ({
                where: (c?: SQL) => {
                    const matched = match(rowsFor(t), c).map((r) => Object.assign(r, u));
                    return Object.assign(Promise.resolve(matched), { returning: async () => matched });
                },
            }),
        }),
        transaction: async (cb: (tx: any) => Promise<any>) => cb(db),
    };
    return db;
}

describe('SharedModel helpers & templateFromDatabase', () => {
    const base = {
        uri: 'ap://shared-unit@1.0.0',
        version: '1.0.0',
        author: 'Accord Project',
        license: 'Apache-2.0',
        metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
        text: { templateText: 'Amount {{amount}}' },
    };

    it('builds SharedModel URI candidates and detects when resolution is needed', () => {
        expect(sharedModelUriCandidates(undefined)).toEqual([]);
        expect(sharedModelUriCandidates('')).toEqual([]);
        expect(sharedModelUriCandidates('sm-1')).toEqual(['sm-1', `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1`]);
        expect(sharedModelUriCandidates(`${SHARED_MODEL_RELATIONSHIP_PREFIX}https%3A%2F%2Fx%2Fm.cto`)).toContain('https://x/m.cto');
        expect(templateNeedsSharedModel(null)).toBe(false);
        expect(templateNeedsSharedModel({})).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: { sharedModel: '   ' } })).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: { sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1` } })).toBe(true);
        expect(templateNeedsSharedModel({ templateModel: { model: {}, sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1` } })).toBe(false);
    });

    it('normalizes bare http(s):// and ap:// SharedModel references without mutating the caller body', () => {
        expect(normalizeSharedModelReference('https://models.accordproject.org/clause.cto')).toBe(
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURIComponent('https://models.accordproject.org/clause.cto')}`,
        );
        expect(normalizeSharedModelReference('HTTPS://models.accordproject.org/clause.cto')).toBe(
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURIComponent('HTTPS://models.accordproject.org/clause.cto')}`,
        );
        expect(normalizeSharedModelReference('ap://shared@1.0.0#abc')).toBe(
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURIComponent('ap://shared@1.0.0#abc')}`,
        );
        expect(normalizeSharedModelReference('sm-1')).toBe('sm-1');
        expect(normalizeSharedModelReference('ftp://example.com/m.cto')).toBe('ftp://example.com/m.cto');
        expect(normalizeSharedModelReference(`${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1`))
            .toBe(`${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1`);

        const body = { templateModel: { typeName: 'org.ex.A', sharedModel: 'https://models.accordproject.org/a.cto' } };
        const normalized = normalizeTemplateBodyReferences(body);
        expect(normalized.templateModel.sharedModel).toBe(
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURIComponent('https://models.accordproject.org/a.cto')}`,
        );
        expect(body.templateModel.sharedModel).toBe('https://models.accordproject.org/a.cto');

        const unchanged = { templateModel: { typeName: 'org.ex.A', sharedModel: 'sm-1' } };
        expect(normalizeTemplateBodyReferences(unchanged)).toBe(unchanged);
        expect(normalizeTemplateBodyReferences(null)).toBeNull();
        expect(normalizeTemplateBodyReferences({ templateModel: { sharedModel: 123 } })).toEqual({
            templateModel: { sharedModel: 123 },
        });
    });

    it('resolves SharedModel from dbExecutor (priority order + percent-encoded URI) and prefers inline model', async () => {
        const db = createMockDb({
            sharedModels: [
                {
                    id: 1,
                    uri: 'https://models.accordproject.org/m.cto',
                    model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [{ filename: 'm.cto', contents: INLINE_CTO }] },
                },
                {
                    id: 2,
                    uri: 'sm-dup',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [{ filename: 'bare.cto', contents: 'namespace org.bare@1.0.0\n@template\nconcept Clause { o Double amount }' }],
                    },
                },
                {
                    id: 3,
                    uri: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-dup`,
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [{ filename: 'pref.cto', contents: 'namespace org.prefixed@1.0.0\n@template\nconcept Clause { o Double amount }' }],
                    },
                },
            ],
        });

        const resolved = await templateFromDatabase({
            ...base,
            templateModel: {
                typeName: 'org.example@1.0.0.Clause',
                sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}https%3A%2F%2Fmodels.accordproject.org%2Fm.cto`,
            },
        }, db);
        expect(resolved.getModelManager().getNamespaces()).toContain('org.example@1.0.0');

        // When both prefixed and bare SharedModel rows exist, exact match wins first
        const exactPrefixed = await templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.prefixed@1.0.0.Clause', sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-dup` },
        }, db);
        expect(exactPrefixed.getModelManager().getNamespaces()).toContain('org.prefixed@1.0.0');

        const inlineOnly = await templateFromDatabase({
            ...base,
            templateModel: {
                typeName: 'org.example@1.0.0.Clause',
                sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}missing`,
                model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [{ filename: 'm.cto', contents: INLINE_CTO }] },
            },
        });
        expect(inlineOnly.getModelManager().getNamespaces()).toContain('org.example@1.0.0');
    });

    it('throws typed errors instead of TypeError for missing/unsupported models and invalid logic ids', async () => {
        const db = createMockDb({
            sharedModels: [{ id: 1, uri: 'sm-json', model: { $class: 'org.accordproject.protocol@1.0.0.JsonModel', model: {} } }],
        });
        await expect(templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.example@1.0.0.Clause', sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}missing` },
        }, db)).rejects.toMatchObject({ code: 'SHARED_MODEL_NOT_FOUND', statusCode: 404 });

        await expect(templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.example@1.0.0.Clause', sharedModel: SHARED_MODEL_RELATIONSHIP_PREFIX },
        }, db)).rejects.toMatchObject({ code: 'SHARED_MODEL_NOT_FOUND', statusCode: 404, details: { identifier: SHARED_MODEL_RELATIONSHIP_PREFIX } });

        await expect(templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.example@1.0.0.Clause', sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-json` },
        }, db)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422, details: { modelClass: 'org.accordproject.protocol@1.0.0.JsonModel' } });

        await expect(templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.example@1.0.0.Clause' },
        })).rejects.toBeInstanceOf(ValidationError);

        await expect(templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.example@1.0.0.Clause', model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel' } },
        })).rejects.toBeInstanceOf(ValidationError);

        await expect(templateFromDatabase({
            ...base,
            templateModel: { typeName: 'org.example@1.0.0.Clause', sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1` },
        })).rejects.toBeInstanceOf(ValidationError);

        await expect(templateFromDatabase({
            ...base,
            templateModel: {
                typeName: 'org.example@1.0.0.Clause',
                model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [{ filename: 'm.cto', contents: INLINE_CTO }] },
            },
            logic: { codes: [{ id: '', value: 'export {};' }] },
        })).rejects.toBeInstanceOf(InvalidPayloadError);
    });
});

describe('HTTP routes with SharedModel-linked templates', () => {
    let modelCtoFiles: Array<{ filename: string; contents: string }>;
    let templateText: string;
    let logicTs: string;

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

    beforeAll(() => {
        const modelDir = path.join(FIXTURE, 'model');
        modelCtoFiles = fs.readdirSync(modelDir)
            .filter((f) => f.endsWith('.cto'))
            .map((f) => ({ filename: f, contents: fs.readFileSync(path.join(modelDir, f), 'utf8') }));
        templateText = fs.readFileSync(path.join(FIXTURE, 'text/grammar.tem.md'), 'utf8');
        logicTs = fs.readFileSync(path.join(FIXTURE, 'logic/logic.ts'), 'utf8');
    });

    function buildApp(db = createMockDb()) {
        const app = express();
        app.use(express.json({ limit: '10mb' }));
        app.use((_req, res, next) => {
            res.locals.db = db;
            res.locals.policyContext = createLegacyPolicyContext(db);
            next();
        });
        app.use('/templates', templatesRouter);
        app.use('/agreements', agreementsRouter);
        app.use(globalErrorHandler);
        return app;
    }

    it('creates a SharedModel-linked template and runs convert + trigger end-to-end', async () => {
        const db = createMockDb({
            sharedModels: [{
                id: 1,
                uri: 'sm-late-delivery',
                model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: modelCtoFiles },
            }],
        });
        const app = buildApp(db);

        const tplPayload = {
            uri: 'ap://late-delivery-shared@1.0.0',
            author: 'Accord Project',
            version: '1.0.0',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            templateModel: { typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel', sharedModel: 'sm-late-delivery' },
            text: { templateText },
            logic: { codes: [{ id: 'logic.ts', type: 'TYPESCRIPT', encoding: 'PLAIN_TEXT', value: logicTs }] },
        };
        const tplRes = await request(app).post('/templates').send(tplPayload);
        expect(tplRes.status).toBe(200);
        expect(tplRes.body.templateModel.sharedModel).toBe(`${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-late-delivery`);

        // PUT /templates/:id also forwards res.locals.db into templateValidation
        const putSame = await request(app).put('/templates/1').send(tplPayload);
        expect(putSame.status).toBe(200);

        const putChanged = await request(app).put('/templates/1').send({ ...tplPayload, version: '2.0.0' });
        expect(putChanged.status).toBe(409);
        expect(putChanged.body.error.code).toBe('TEMPLATE_IMMUTABLE');

        const putMissingSm = await request(app).put('/templates/1').send({
            ...tplPayload,
            templateModel: { typeName: tplPayload.templateModel.typeName, sharedModel: 'does-not-exist' },
        });
        expect(putMissingSm.status).toBe(404);
        expect(putMissingSm.body.error.code).toBe('SHARED_MODEL_NOT_FOUND');

        const agRes = await request(app).post('/agreements').send({
            uri: 'ag-shared-1',
            template: 'ap://late-delivery-shared@1.0.0',
            agreementStatus: 'DRAFT',
            data: agreementData,
        });
        expect(agRes.status).toBe(200);

        const convRes = await request(app).get('/agreements/1/convert/html');
        expect(convRes.status).toBe(200);
        expect(convRes.text).toContain('Late Delivery and Penalty');

        const trigRes = await request(app).post('/agreements/1/trigger').send({
            $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
            forceMajeure: false,
            agreedDelivery: '2017-12-01T03:24:00Z',
            deliveredAt: '2017-12-20T03:24:00Z',
            goodsValue: 200,
        });
        expect(trigRes.status).toBe(200);
        expect(trigRes.body.result.penalty).toBe(4);
        expect(trigRes.body.state.count).toBe(1);
    });

    it('returns typed 404 / 422 (never 500 TypeError) when SharedModel or model is missing', async () => {
        const db = createMockDb({
            templates: [{
                id: 1,
                uri: 'ap://orphan@1.0.0',
                author: 'Accord Project',
                version: '1.0.0',
                license: 'Apache-2.0',
                metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
                templateModel: {
                    typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}deleted-sm`,
                },
                text: { templateText },
                logic: null,
            }],
            agreements: [{
                id: 1,
                uri: 'ag-orphan',
                template: 'resource:org.accordproject.protocol@1.0.0.Template#ap%3A%2F%2Forphan%401.0.0',
                templateHash: null,
                data: agreementData,
                state: null,
                agreementStatus: 'DRAFT',
            }],
        });
        const app = buildApp(db);

        const missingSm = await request(app).post('/templates').send({
            uri: 'ap://missing-sm@1.0.0',
            author: 'Accord Project',
            version: '1.0.0',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            templateModel: { typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel', sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}nope` },
            text: { templateText },
        });
        expect(missingSm.status).toBe(404);
        expect(missingSm.body.error.code).toBe('SHARED_MODEL_NOT_FOUND');

        const noModel = await request(app).post('/templates').send({
            uri: 'ap://no-model@1.0.0',
            author: 'Accord Project',
            version: '1.0.0',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            templateModel: { typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel' },
            text: { templateText },
        });
        expect(noModel.status).toBe(422);
        expect(noModel.body.error.code).toBe('VALIDATION_ERROR');

        const convOrphan = await request(app).get('/agreements/1/convert/html');
        expect(convOrphan.status).toBe(404);
        expect(convOrphan.body.error.code).toBe('SHARED_MODEL_NOT_FOUND');
    });

    it('accepts bare https:// and ap:// SharedModel URLs on POST/PUT /templates and convert', async () => {
        const httpsUri = 'https://models.accordproject.org/clause.cto';
        const apUri = 'ap://shared-clause@1.0.0#abc123';
        const db = createMockDb({
            sharedModels: [
                {
                    id: 1,
                    uri: httpsUri,
                    model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: modelCtoFiles },
                },
                {
                    id: 2,
                    uri: apUri,
                    model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: modelCtoFiles },
                },
            ],
        });
        const app = buildApp(db);

        const basePayload = {
            uri: 'ap://bare-https-sm@1.0.0',
            author: 'Accord Project',
            version: '1.0.0',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            templateModel: {
                typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                sharedModel: httpsUri,
            },
            text: { templateText },
        };

        const postHttps = await request(app).post('/templates').send(basePayload);
        expect(postHttps.status).toBe(200);
        expect(postHttps.body.templateModel.sharedModel).toBe(`${SHARED_MODEL_RELATIONSHIP_PREFIX}${httpsUri}`);

        const postAp = await request(app).post('/templates').send({
            ...basePayload,
            uri: 'ap://bare-ap-sm@1.0.0',
            templateModel: { typeName: basePayload.templateModel.typeName, sharedModel: apUri },
        });
        expect(postAp.status).toBe(200);

        const putNoop = await request(app).put('/templates/1').send(basePayload);
        expect(putNoop.status).toBe(200);

        const putChanged = await request(app).put('/templates/1').send({
            ...basePayload,
            templateModel: { typeName: basePayload.templateModel.typeName, sharedModel: apUri },
        });
        expect(putChanged.status).toBe(409);
        expect(putChanged.body.error.code).toBe('TEMPLATE_IMMUTABLE');

        const postMissing = await request(app).post('/templates').send({
            ...basePayload,
            uri: 'ap://missing-https-sm@1.0.0',
            templateModel: { typeName: basePayload.templateModel.typeName, sharedModel: 'https://models.accordproject.org/missing.cto' },
        });
        expect(postMissing.status).toBe(404);
        expect(postMissing.body.error.code).toBe('SHARED_MODEL_NOT_FOUND');

        const agRes = await request(app).post('/agreements').send({
            uri: 'ag-bare-sm-1',
            template: 'ap://bare-https-sm@1.0.0',
            agreementStatus: 'DRAFT',
            data: agreementData,
        });
        expect(agRes.status).toBe(200);

        const convRes = await request(app).get('/agreements/1/convert/html');
        expect(convRes.status).toBe(200);
        expect(convRes.text).toContain('Late Delivery and Penalty');
    });
});
