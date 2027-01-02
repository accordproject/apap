import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import agreementsRouter from './agreements';
import { globalErrorHandler } from '../middleware/errorHandler';
import { AgreementNotFoundError, AgreementConversionError } from '../services/errors';
import { AuthenticatedPrincipal, DevelopmentPrincipal } from '../auth/types';
import { createPolicyContext } from '../services/policy';

// This file covers the LCP-related additions to the agreements router
// (/:id/terms, /:id/legal-context, and the Link header on GET /:id) at the
// HTTP layer. Kept separate from the existing agreements.test.ts (which
// exercises /:id/trigger and POST / against real template archives) because
// these routes only need the service layer mocked, not a real DB or a real
// .cta archive — agreementService.convertAgreement and lcpService are
// unit-tested directly in their own *.test.ts files.
jest.mock('../services/agreementService', () => ({
    ...(jest.requireActual('../services/agreementService') as object),
    convertAgreement: jest.fn(),
    triggerAgreement: jest.fn(),
}));
jest.mock('../services/lcpService', () => ({
    getAgreementTerms: jest.fn(),
    buildAgreementLegalContext: jest.fn(),
    resolvePublicBaseUrl: jest.fn(() => 'https://apap.example'),
}));
// buildCrudRouter's GET /:id issues a real Drizzle query; mock the table/db
// query chain so a bare `GET /agreements/:id` can be exercised without Postgres.
jest.mock('../db/schema', () => ({
    Agreement: { id: { columnType: 'PgSerial' }, uri: { columnType: 'PgText' } },
    AgreementInsertSchema: { safeParse: jest.fn(() => ({ success: true })) },
    Template: {},
}));

import { getAgreementTerms, buildAgreementLegalContext } from '../services/lcpService';
import { convertAgreement, triggerAgreement } from '../services/agreementService';
const mockedConvertAgreement = convertAgreement as jest.MockedFunction<typeof convertAgreement>;
const mockedGetAgreementTerms = getAgreementTerms as jest.MockedFunction<typeof getAgreementTerms>;
const mockedBuildAgreementLegalContext = buildAgreementLegalContext as jest.MockedFunction<
    typeof buildAgreementLegalContext
>;

beforeEach(() => {
    jest.clearAllMocks();
});

function buildApp(mockDb: any, policyContext?: any) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        res.locals.db = mockDb;
        if (policyContext !== undefined) {
            res.locals.policyContext = policyContext;
        }
        next();
    });
    app.use('/agreements', agreementsRouter);
    app.use(globalErrorHandler);
    return app;
}

describe('GET /agreements/:id/terms', () => {
    it('serves the terms body with a matching ETag and CORS header', async () => {
        mockedGetAgreementTerms.mockResolvedValue({
            body: '# Terms',
            atrHash: `0x${'a'.repeat(64)}`,
            contentType: 'text/markdown; charset=utf-8',
        });
        const app = buildApp({});

        const res = await request(app).get('/agreements/1/terms');

        expect(res.status).toBe(200);
        expect(res.text).toBe('# Terms');
        expect(res.headers['content-type']).toContain('text/markdown');
        expect(res.headers['etag']).toBe(`"0x${'a'.repeat(64)}"`);
        expect(res.headers['access-control-allow-origin']).toBe('*');
        expect(res.headers['access-control-expose-headers']).toBe('ETag');
    });

    it('rejects a non-numeric id with 400 INVALID_IDENTIFIER without calling the service', async () => {
        const app = buildApp({});
        const res = await request(app).get('/agreements/not-a-number/terms');
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_IDENTIFIER');
        expect(mockedGetAgreementTerms).not.toHaveBeenCalled();
    });

    it('propagates AgreementNotFoundError as a 404', async () => {
        mockedGetAgreementTerms.mockRejectedValue(new AgreementNotFoundError(999));
        const app = buildApp({});
        const res = await request(app).get('/agreements/999/terms');
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('AGREEMENT_NOT_FOUND');
    });
});

describe('Agreement routes reject identifiers the RI cannot route by (#309)', () => {
    const routes: Array<[string, (app: express.Application, id: string) => request.Test]> = [
        ['GET /:id', (app, id) => request(app).get(`/agreements/${id}`)],
        ['GET /:id/terms', (app, id) => request(app).get(`/agreements/${id}/terms`)],
        ['GET /:id/legal-context', (app, id) => request(app).get(`/agreements/${id}/legal-context`)],
        ['GET /:id/convert/:format', (app, id) => request(app).get(`/agreements/${id}/convert/markdown`)],
        ['POST /:id/trigger', (app, id) => request(app).post(`/agreements/${id}/trigger`).send({ $class: 'test.Request' })],
    ];
    const cases = routes.flatMap(([name, send]) => ['abc', 'true', '1abc', '2147483648'].map((id) => [name, id, send] as const));

    it.each(cases)('%s returns 400 INVALID_IDENTIFIER for %s without calling a service', async (_name, id, send) => {
        const db = { select: jest.fn() };
        const res = await send(buildApp(db), id);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            error: {
                code: 'INVALID_IDENTIFIER',
                message: 'Invalid Agreement identifier: expected an integer from 1 to 2147483647',
                details: { identifier: id },
            },
        });
        expect(db.select).not.toHaveBeenCalled();
        expect(mockedGetAgreementTerms).not.toHaveBeenCalled();
        expect(mockedBuildAgreementLegalContext).not.toHaveBeenCalled();
        expect(convertAgreement).not.toHaveBeenCalled();
        expect(triggerAgreement).not.toHaveBeenCalled();
    });
});

describe('Agreement sub-routes accept the agreement URI as well as its id (#410)', () => {
    const uri = 'apap://agreements/7';
    const encodedUri = encodeURIComponent(uri);

    function uriLookupDb(rows: Array<{ id: number }>) {
        const db: any = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn<any>().mockResolvedValue(rows),
        };
        return db;
    }

    const routes: Array<[string, (app: express.Application, id: string) => request.Test, () => jest.Mock]> = [
        ['GET /:id/terms', (app, id) => request(app).get(`/agreements/${id}/terms`), () => mockedGetAgreementTerms as any],
        [
            'GET /:id/legal-context',
            (app, id) => request(app).get(`/agreements/${id}/legal-context`),
            () => mockedBuildAgreementLegalContext as any,
        ],
        [
            'GET /:id/convert/:format',
            (app, id) => request(app).get(`/agreements/${id}/convert/markdown`),
            () => mockedConvertAgreement as any,
        ],
        [
            'POST /:id/trigger',
            (app, id) => request(app).post(`/agreements/${id}/trigger`).send({ $class: 'test.Request' }),
            () => triggerAgreement as any,
        ],
    ];

    beforeEach(() => {
        mockedGetAgreementTerms.mockResolvedValue({
            body: '# Terms',
            atrHash: `0x${'c'.repeat(64)}`,
            contentType: 'text/markdown; charset=utf-8',
        });
        mockedBuildAgreementLegalContext.mockResolvedValue({
            $class: 'org.accordproject.protocol@1.0.0.LegalContext',
            terms: 'https://apap.example/agreements/7/terms',
            termsFormat: 'markdown',
            acceptanceRequired: false,
            api: 'https://apap.example/agreements/7',
        });
        mockedConvertAgreement.mockResolvedValue('# Agreement');
        (triggerAgreement as any).mockResolvedValue({ result: {} });
    });

    it.each(routes)('%s looks up a percent-encoded URI and passes its id to the service', async (_name, send, service) => {
        const db = uriLookupDb([{ id: 7 }]);

        const res = await send(buildApp(db), encodedUri);

        expect(res.status).toBe(200);
        expect(db.select).toHaveBeenCalledTimes(1);
        expect(db.limit).toHaveBeenCalledWith(1);
        expect(service()).toHaveBeenCalledTimes(1);
        expect(service().mock.calls[0]).toContain(7);
    });

    it.each(routes)('%s returns 404 AGREEMENT_NOT_FOUND for a URI that matches no agreement', async (_name, send, service) => {
        const res = await send(buildApp(uriLookupDb([])), encodedUri);

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('AGREEMENT_NOT_FOUND');
        expect(service()).not.toHaveBeenCalled();
    });

    it.each(routes)('%s still uses an integer id directly, without a lookup', async (_name, send, service) => {
        const db = uriLookupDb([]);

        const res = await send(buildApp(db), '7');

        expect(res.status).toBe(200);
        expect(db.select).not.toHaveBeenCalled();
        expect(service().mock.calls[0]).toContain(7);
    });
});

describe('GET /agreements/:id/legal-context', () => {
    it('returns the LegalContext document as JSON with CORS enabled', async () => {
        mockedBuildAgreementLegalContext.mockResolvedValue({
            $class: 'org.accordproject.protocol@1.0.0.LegalContext',
            terms: 'https://apap.example/agreements/1/terms',
            termsFormat: 'markdown',
            acceptanceRequired: false,
            api: 'https://apap.example/agreements/1',
        });
        const app = buildApp({});

        const res = await request(app).get('/agreements/1/legal-context');

        expect(res.status).toBe(200);
        expect(res.body.terms).toBe('https://apap.example/agreements/1/terms');
        expect(res.body.atrHash).toBeUndefined();
        expect(res.headers['access-control-allow-origin']).toBe('*');
    });

    it('propagates AgreementNotFoundError as a 404', async () => {
        mockedBuildAgreementLegalContext.mockRejectedValue(new AgreementNotFoundError(404));
        const app = buildApp({});
        const res = await request(app).get('/agreements/404/legal-context');
        expect(res.status).toBe(404);
    });
});

describe('GET /agreements/:id Link headers', () => {
    function crudMockDb(returnRows: any[]) {
        const mock: any = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            limit: jest.fn<any>().mockResolvedValue(returnRows),
        };
        return mock;
    }

    it('advertises legal-context and terms-of-service links on a found agreement', async () => {
        const app = buildApp(crudMockDb([{ id: 1, uri: 'apap://agreements/1' }]));

        const res = await request(app).get('/agreements/1');

        expect(res.status).toBe(200);
        expect(res.body.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
        expect(res.body).not.toHaveProperty('id');
        expect(res.headers['link']).toBe(
            '<./1/legal-context>; rel="legal-context", <./1/terms>; rel="terms-of-service"',
        );
    });

    it.each(['1', encodeURIComponent('apap://agreements/1')])('sends the same links for HEAD as for GET (%s)', async (id) => {
        const app = buildApp(crudMockDb([{ id: 1, uri: 'apap://agreements/1' }]));

        const get = await request(app).get(`/agreements/${id}`);
        const head = await request(app).head(`/agreements/${id}`);

        expect(head.status).toBe(200);
        expect(head.headers['link']).toBeDefined();
        expect(head.headers['link']).toBe(get.headers['link']);
        expect(head.text).toBeFalsy();
    });

    it.each(['1', encodeURIComponent('apap://agreements/1')])(
        'resolves GET and HEAD links under a proxy prefix with a trailing slash (%s)',
        async (id) => {
            const app = buildApp(crudMockDb([{ id: 1, uri: 'apap://agreements/1' }]));
            const path = `/agreements/${id}/`;
            const publicUrl = `https://apap.example/api/v1${path}`;

            const get = await request(app).get(path).expect(200);
            const head = await request(app).head(path).expect(200);

            expect(get.headers.link).toBe(
                '<./legal-context>; rel="legal-context", <./terms>; rel="terms-of-service"',
            );
            expect(head.headers.link).toBe(get.headers.link);
            expect(head.text).toBeFalsy();
            const targets = [...get.headers.link.matchAll(/<([^>]+)>/g)]
                .map(([, target]) => new URL(target, publicUrl).href);
            expect(targets).toEqual([`${publicUrl}legal-context`, `${publicUrl}terms`]);
        },
    );

    it.each(['/agreements/999', '/agreements/999/'])('omits GET and HEAD links on a 404 (%s)', async (path) => {
        const app = buildApp(crudMockDb([]));

        const get = await request(app).get(path).expect(404);
        const head = await request(app).head(path).expect(404);

        expect(get.headers.link).toBeUndefined();
        expect(head.headers.link).toBeUndefined();
    });

    it.each(['/agreements/1/terms', '/agreements/1/terms/'])('omits links on nested routes (%s)', async (path) => {
        mockedGetAgreementTerms.mockResolvedValue({
            body: 'x',
            atrHash: `0x${'b'.repeat(64)}`,
            contentType: 'text/markdown; charset=utf-8',
        });
        const app = buildApp(crudMockDb([{ id: 1 }]));

        const res = await request(app).get(path).expect(200);

        expect(res.headers['link']).toBeUndefined();
    });

    it.each([
        ['at the root', 'https://apap.example/agreements/1', 'https://apap.example/agreements/1'],
        ['under a proxy subpath', 'https://apap.example/api/v1/agreements/1', 'https://apap.example/api/v1/agreements/1'],
        [
            'for a uri with a raw colon',
            'https://apap.example/api/v1/agreements/apap:1',
            'https://apap.example/api/v1/agreements/apap:1',
        ],
    ])('advertises links that resolve against the public request URL %s', async (_name, publicUrl, expected) => {
        const app = buildApp(crudMockDb([{ id: 1, uri: 'apap:1' }]));

        // The proxy removes everything before /agreements.
        const res = await request(app).get(publicUrl.slice(publicUrl.indexOf('/agreements')));
        const targets = [...res.headers['link'].matchAll(/<([^>]+)>/g)].map(([, target]) => new URL(target, publicUrl).href);

        expect(targets).toEqual([`${expected}/legal-context`, `${expected}/terms`]);
    });

    it('advertises links that resolve when the router is mounted under a sub-path', async () => {
        const customApp = express();
        customApp.use(express.json());
        customApp.use((_req, res, next) => {
            res.locals.db = crudMockDb([{ id: 1, uri: 'apap://agreements/1' }]);
            next();
        });
        customApp.use('/v1/agreements', agreementsRouter);

        const res = await request(customApp).get('/v1/agreements/1');

        expect(res.status).toBe(200);
        const targets = [...res.headers['link'].matchAll(/<([^>]+)>/g)]
            .map(([, target]) => new URL(target, 'https://apap.example/v1/agreements/1').pathname);
        expect(targets).toEqual(['/v1/agreements/1/legal-context', '/v1/agreements/1/terms']);
    });

    it('advertises the links on an agreement fetched by its URI, keeping the encoded URI', async () => {
        const encodedUri = encodeURIComponent('apap://agreements/7');
        const app = buildApp(crudMockDb([{ id: 7, uri: 'apap://agreements/7' }]));

        const res = await request(app).get(`/agreements/${encodedUri}`);

        expect(res.status).toBe(200);
        expect(res.headers['link']).toBe(
            `<./${encodedUri}/legal-context>; rel="legal-context", ` +
                `<./${encodedUri}/terms>; rel="terms-of-service"`,
        );
    });

    it('does not set a Link header when no agreement has the URI', async () => {
        const app = buildApp(crudMockDb([]));

        const res = await request(app).get(`/agreements/${encodeURIComponent('apap://agreements/404')}`);

        expect(res.status).toBe(404);
        expect(res.headers['link']).toBeUndefined();
    });

    it('does not set a Link header when the identifier is neither an id nor a URI', async () => {
        const app = buildApp(crudMockDb([{ id: 1 }]));

        const res = await request(app).get('/agreements/not-an-identifier');

        expect(res.status).toBe(400);
        expect(res.headers['link']).toBeUndefined();
    });

    it('advertises a legal-context link that resolves for a URI-addressed agreement', async () => {
        mockedBuildAgreementLegalContext.mockResolvedValue({
            $class: 'org.accordproject.protocol@1.0.0.LegalContext',
            terms: 'https://apap.example/agreements/7/terms',
            termsFormat: 'markdown',
            acceptanceRequired: false,
            api: 'https://apap.example/agreements/7',
        });
        // The CRUD GET replaces the row it read with the Concerto form, so each query
        // gets its own copy of the row.
        const db = crudMockDb([]);
        db.limit.mockImplementation(async () => [{ id: 7, uri: 'apap://agreements/7' }]);
        const app = buildApp(db);

        const requestPath = `/agreements/${encodeURIComponent('apap://agreements/7')}`;
        const res = await request(app).get(requestPath);
        const legalContextLink = /<([^>]+)>; rel="legal-context"/.exec(res.headers['link'])?.[1];
        const followed = await request(app).get(new URL(legalContextLink as string, `https://apap.example${requestPath}`).pathname);

        expect(followed.status).toBe(200);
        expect(mockedBuildAgreementLegalContext).toHaveBeenCalledWith(expect.anything(), 7, 'https://apap.example');
    });
});

describe('GET /agreements/:id/convert/:format', () => {
    it('serves the converted html agreement draft with text/html content-type', async () => {
        mockedConvertAgreement.mockResolvedValue('<html><body><h1>Agreement</h1></body></html>');
        const app = buildApp({});

        const res = await request(app).get('/agreements/1/convert/html');

        expect(res.status).toBe(200);
        expect(res.text).toBe('<html><body><h1>Agreement</h1></body></html>');
        expect(res.headers['content-type']).toContain('text/html');
        expect(mockedConvertAgreement).toHaveBeenCalledWith(
            expect.anything(),
            1,
            'html',
        );
    });

    it('serves the converted markdown agreement draft with text/markdown content-type', async () => {
        mockedConvertAgreement.mockResolvedValue('# Agreement Markdown Draft');
        const app = buildApp({});

        const res = await request(app).get('/agreements/42/convert/markdown');

        expect(res.status).toBe(200);
        expect(res.text).toBe('# Agreement Markdown Draft');
        expect(res.headers['content-type']).toContain('text/markdown');
        expect(mockedConvertAgreement).toHaveBeenCalledWith(
            expect.anything(),
            42,
            'markdown',
        );
    });

    it.each(['html', 'markdown'])('stops a browser running scripts from a converted %s draft', async (format) => {
        mockedConvertAgreement.mockResolvedValue('<script>alert(1)</script>');
        const app = buildApp({});

        const res = await request(app).get(`/agreements/1/convert/${format}`);

        expect(res.status).toBe(200);
        const directives = res.headers['content-security-policy'].split(';').map((d) => d.trim());
        // A bare `sandbox`: no allow-scripts or allow-same-origin.
        expect(directives).toContain('sandbox');
        expect(directives).toContain("default-src 'none'");
        expect(directives.some((d) => d.startsWith('script-src'))).toBe(false);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
    });

    it('propagates AgreementNotFoundError as a 404', async () => {
        mockedConvertAgreement.mockRejectedValue(new AgreementNotFoundError(999));
        const app = buildApp({});

        const res = await request(app).get('/agreements/999/convert/html');

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('AGREEMENT_NOT_FOUND');
    });

    it('propagates AgreementConversionError as a 500', async () => {
        mockedConvertAgreement.mockRejectedValue(new AgreementConversionError(1, 'html', 'Template error'));
        const app = buildApp({});

        const res = await request(app).get('/agreements/1/convert/html');

        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe('AGREEMENT_CONVERSION_FAILED');
    });

    it.each(['pdf', 'plaintext', 'ciceromark', 'HTML', 'toString'])(
        'rejects unsupported format %j with 400 INVALID_PAYLOAD before calling convertAgreement',
        async (format) => {
            const app = buildApp({});

            const res = await request(app).get(`/agreements/1/convert/${format}`);

            expect(res.status).toBe(400);
            expect(res.body).toEqual({
                error: {
                    code: 'INVALID_PAYLOAD',
                    message: expect.stringContaining(`Unsupported conversion format: ${format}`),
                    details: {
                        format,
                        supportedFormats: ['html', 'markdown'],
                    },
                },
            });
            expect(mockedConvertAgreement).not.toHaveBeenCalled();
        },
    );
});

describe('PolicyContext boundaries on agreements router', () => {
    it('passes an explicit public PolicyContext to LCP endpoints even when res.locals.policyContext lacks scopes', async () => {
        mockedGetAgreementTerms.mockResolvedValue({
            body: '# Terms',
            atrHash: `0x${'a'.repeat(64)}`,
            contentType: 'text/markdown; charset=utf-8',
        });
        mockedBuildAgreementLegalContext.mockResolvedValue({
            $class: 'org.accordproject.protocol@1.0.0.LegalContext',
            terms: 'https://apap.example/agreements/1/terms',
            termsFormat: 'markdown',
            acceptanceRequired: false,
            api: 'https://apap.example/agreements/1',
        });
        const unprivilegedContext = createPolicyContext(
            {} as any,
            new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], [], {}),
        );
        const app = buildApp({}, unprivilegedContext);

        const termsRes = await request(app).get('/agreements/1/terms');
        expect(termsRes.status).toBe(200);
        expect((mockedGetAgreementTerms.mock.calls[0][0] as any).principal).toBeInstanceOf(DevelopmentPrincipal);

        const lcpRes = await request(app).get('/agreements/1/legal-context');
        expect(lcpRes.status).toBe(200);
        expect((mockedBuildAgreementLegalContext.mock.calls[0][0] as any).principal).toBeInstanceOf(DevelopmentPrincipal);
    });

    it('rejects POST /agreements without apap:agreements:write before validation or DB access', async () => {
        const db: any = { insert: jest.fn(), select: jest.fn() };
        const deniedContext = createPolicyContext(
            db,
            new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], ['apap:agreements:read'], {}),
        );

        const res = await request(buildApp(db, deniedContext))
            .post('/agreements')
            .send({ uri: 'apap://agreement-1', template: 'https://templates.example/a.cta' });

        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
        expect(db.insert).not.toHaveBeenCalled();
        expect(db.select).not.toHaveBeenCalled();
    });
});
