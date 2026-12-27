import request from 'supertest';
import express from 'express';
import { PgDialect } from 'drizzle-orm/pg-core';
import { jest } from '@jest/globals';
import { Agreement, SharedModel, Template } from '../db/schema';
import { globalErrorHandler } from '../middleware/errorHandler';
import { restJsonBodyParser } from '../middleware/jsonBodyParser';
import { createLegacyPolicyContext } from '../services/policy';
import templatesRouter from './templates';
import agreementsRouter from './agreements';
import sharedModelsRouter from './sharedmodels';
import capabilitiesRouter from './capabilities';
import authRouter from './auth';
import lcpRouter from './lcp';
import mcpRouter, { sessionLastActivity, transports } from './mcp';

const SAMPLE_TEMPLATE: Record<string, unknown> = {
    id: 1,
    uri: 'ap://latedeliveryandpenalty@0.15.0#e2ehash',
    author: 'Accord Project',
    displayName: 'Late Delivery and Penalty',
    version: '0.15.0',
    description: 'Late delivery clause',
    license: 'Apache-2.0',
    keywords: ['delivery', 'penalty'],
    metadata: {
        $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
        runtime: 'cicero',
    },
    templateModel: {
        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
        ctoFiles: [],
    },
    text: {
        $class: 'org.accordproject.protocol@1.0.0.TemplateText',
        templateMark: 'Late delivery clause',
    },
    logic: null,
    sampleRequest: null,
    hash: 'e2ehash',
};

const SAMPLE_SHARED_MODEL: Record<string, unknown> = {
    id: 1,
    uri: 'ap://shared/test-model@1.0.0',
    model: {
        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
        ctoFiles: [],
    },
};

const SAMPLE_AGREEMENT: Record<string, unknown> = {
    id: 1,
    uri: 'ap://agreement-e2e-1',
    template: 'ap://latedeliveryandpenalty@0.15.0#e2ehash',
    data: {
        $class: 'org.accordproject.latedeliveryandpenalty@0.15.0.LateDeliveryAndPenaltyContract',
        forceMajeure: false,
    },
    agreementStatus: 'DRAFT',
    agreementParties: [],
    historyEntries: [],
    attachments: [],
    signatures: [],
    termsHash: 'e2e-terms-hash',
    atr: null,
    atrHash: null,
    state: null,
};

function createE2EDb() {
    const dialect = new PgDialect();

    return {
        select: jest.fn((projection?: Record<string, unknown>) => {
            const isCountQuery = Boolean(projection && 'count' in projection);
            let targetTable: unknown;
            let queryParams: unknown[] = [];

            const resolveRows = () => {
                if (isCountQuery) {
                    if (targetTable === Template) return [{ count: 1 }];
                    if (targetTable === Agreement) return [{ count: 1 }];
                    if (targetTable === SharedModel) return [{ count: 1 }];
                    return [{ count: 0 }];
                }
                const source = targetTable === Template
                    ? [SAMPLE_TEMPLATE]
                    : targetTable === Agreement
                        ? [SAMPLE_AGREEMENT]
                        : targetTable === SharedModel
                            ? [SAMPLE_SHARED_MODEL]
                            : [];

                if (queryParams.length > 0 && typeof queryParams[0] === 'number') {
                    return source.filter((row) => row.id === queryParams[0]);
                }
                if (queryParams.length > 0 && typeof queryParams[0] === 'string') {
                    return source.filter((row) => row.uri === queryParams[0]);
                }
                return source;
            };

            const chain: any = {
                from: jest.fn((table: unknown) => {
                    targetTable = table;
                    return chain;
                }),
                where: jest.fn((condition: any) => {
                    if (condition) {
                        const built = dialect.sqlToQuery(condition);
                        queryParams = built.params;
                    }
                    return chain;
                }),
                orderBy: jest.fn(() => chain),
                limit: jest.fn(() => chain),
                offset: jest.fn(() => chain),
                then: (resolve: (val: any) => any, reject?: (err: any) => any) =>
                    Promise.resolve(resolveRows()).then(resolve, reject),
            };
            return chain;
        }),
    } as any;
}

function createFullApp() {
    const app = express();
    const db = createE2EDb();

    app.use(restJsonBodyParser);
    app.use((_req, res, next) => {
        res.locals.db = db;
        res.locals.policyContext = createLegacyPolicyContext(db);
        next();
    });

    app.use('/templates', templatesRouter);
    app.use('/agreements', agreementsRouter);
    app.use('/sharedmodels', sharedModelsRouter);
    app.use('/capabilities', capabilitiesRouter);
    app.use('/', mcpRouter);
    app.use('/', authRouter);
    app.use('/', lcpRouter);
    app.use(globalErrorHandler);

    return app;
}

describe('APAP and MCP End-to-End HTTP Workflows (#147)', () => {
    let logSpy: ReturnType<typeof jest.spyOn>;
    let warnSpy: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        logSpy.mockRestore();
        warnSpy.mockRestore();
        for (const sid of Object.keys(transports)) {
            try {
                transports[sid]?.close?.();
            } catch {
                // ignore cleanup errors
            }
            delete transports[sid];
        }
        for (const sid of Object.keys(sessionLastActivity)) {
            delete sessionLastActivity[sid];
        }
    });

    it('routes across mounted REST, discovery, LCP, and capability endpoints on one app', async () => {
        const app = createFullApp();

        const capRes = await request(app).get('/capabilities').expect(200);
        expect(capRes.body.$class).toBe('org.accordproject.protocol@1.0.0.Capabilities');

        const oauthRes = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
        expect(oauthRes.body.issuer).toBeDefined();

        const lcpRes = await request(app).get('/.well-known/legal-context.json').expect(404);
        expect(lcpRes.body.error).toBeDefined();

        const sharedModelsRes = await request(app).get('/sharedmodels').expect(200);
        expect(sharedModelsRes.body.items).toHaveLength(1);
        expect(sharedModelsRes.body.items[0].$class).toBe('org.accordproject.protocol@1.0.0.SharedModel');

        const templateRes = await request(app).get('/templates/1').expect(200);
        expect(templateRes.body.$class).toBe('org.accordproject.protocol@1.0.0.Template');

        const agreementRes = await request(app).get('/agreements/1').expect(200);
        expect(agreementRes.body.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
        expect(agreementRes.headers.link).toContain('</agreements/1/legal-context>; rel="legal-context"');
        expect(agreementRes.headers.link).toContain('</agreements/1/terms>; rel="terms-of-service"');

        const missingRes = await request(app).get('/agreements/9999').expect(404);
        expect(missingRes.headers.link).toBeUndefined();
    });

    it('completes MCP Streamable HTTP session lifecycle through DELETE termination and 404 eviction', async () => {
        const app = createFullApp();

        const initRes = await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .send({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'e2e-http-client', version: '1.0.0' },
                },
            })
            .expect(200);

        const sessionId = initRes.headers['mcp-session-id'];
        expect(typeof sessionId).toBe('string');
        expect(sessionId.length).toBeGreaterThan(0);

        await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({ jsonrpc: '2.0', method: 'notifications/initialized' })
            .expect(202);

        const readAgreementRes = await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({
                jsonrpc: '2.0',
                id: 2,
                method: 'resources/read',
                params: { uri: 'apap://agreements/1' },
            })
            .expect(200);
        expect(readAgreementRes.text).toContain('apap://agreements/1');

        const toolCallRes = await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'getTemplate', arguments: { templateId: '1' } },
            })
            .expect(200);
        expect(toolCallRes.text).toContain('e2ehash');

        await request(app)
            .delete('/mcp')
            .set('mcp-session-id', sessionId)
            .expect(200);

        await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .set('mcp-session-id', sessionId)
            .send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })
            .expect(404);
    });
});
