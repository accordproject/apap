import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import sharedModelsRouter, { SecureFileLoader } from './sharedmodels';
import { concertoValidation } from './concertovalidation';
import { globalErrorHandler } from '../middleware/errorHandler';
import { ModelManager } from '@accordproject/concerto-core';
import {
    ExternalModelBudget,
    MAX_EXTERNAL_MODEL_FILES,
    MAX_EXTERNAL_MODEL_TOTAL_BYTES,
} from './retrievers/allowlist';

jest.mock('./crud', () => ({
    buildCrudRouter: jest.fn(() => {
        const router = express.Router();
        router.post('/', (req, res) => {
            res.status(200).json({ success: true, model: req.body.model });
        });
        return router;
    }),
}));

const app = express();
app.use(express.json());
app.use('/sharedmodels', sharedModelsRouter);
app.use(globalErrorHandler);

describe('SharedModels SSRF Prevention and Retrieval', () => {
    const originalFetch = (global as any).fetch;
    const createMockResponse = (text: string) => ({
        ok: true,
        text: async () => text,
        headers: { get: (name: string): string | null => name === 'content-length' ? '100' : null },
        body: {
            getReader: () => {
                let readCount = 0;
                return {
                    read: async () => {
                        if (readCount++ === 0) {
                            return { done: false, value: new TextEncoder().encode(text) };
                        }
                        return { done: true };
                    },
                    cancel: async () => {}
                };
            }
        }
    });

    beforeEach(() => {
        jest.clearAllMocks();
        (global as any).fetch = originalFetch;
    });

    afterAll(() => {
        (global as any).fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('should reject a transitive import from a non-allowlisted domain', async () => {
        (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
            if (url === 'https://models.accordproject.org/safe.cto') {
                return createMockResponse(`
                    namespace org.accordproject.safe@1.0.0
                    import org.evil@1.0.0.MaliciousAsset from https://evil-attacker.com/malicious.cto
                `);
            }
            return originalFetch(url, options);
        });

        const response = await request(app)
            .post('/sharedmodels')
            .send({ uri: 'https://models.accordproject.org/safe.cto' });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Failed to fetch or parse external model safely.');
        expect(response.body.details).toContain(
            'SSRF Prevention: Transitive import domain or URL not allowed: https://evil-attacker.com/malicious.cto'
        );
    });

    it('should not classify an upstream failure for an allowlisted transitive import as SSRF', async () => {
        const rootCto = `
            namespace org.accordproject.safe@1.0.0
            import org.accordproject.dependency@1.0.0.Dependency
                from https://models.accordproject.org/dependency.cto

            concept SafeAsset {
                o String name
            }
        `;

        (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
            if (url === 'https://models.accordproject.org/safe.cto') {
                return createMockResponse(rootCto);
            }

            if (url === 'https://models.accordproject.org/dependency.cto') {
                return {
                    ok: false,
                    status: 503,
                    statusText: 'Service Unavailable',
                };
            }

            return originalFetch(url, options);
        });

        const response = await request(app)
            .post('/sharedmodels')
            .send({ uri: 'https://models.accordproject.org/safe.cto' });

        expect(response.status).toBe(400);
        expect(response.body.details).toContain('503');
        expect(response.body.details).not.toContain('SSRF Prevention');
    });

    it('should fetch and insert a valid external model successfully', async () => {
        const mockCtoText = `
            namespace org.accordproject.valid@1.0.0
            concept ValidConcept {
                o String name
            }
        `;

        (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
            if (url === 'https://models.accordproject.org/valid.cto') {
                return createMockResponse(mockCtoText);
            }
            return originalFetch(url, options);
        });

        const response = await request(app)
            .post('/sharedmodels')
            .send({ uri: 'https://models.accordproject.org/valid.cto' });

        expect(response.status).toBe(200);
        expect(response.body.success).toBe(true);
        expect(response.body.model).toBeDefined();
        expect(response.body.model.ctoFiles).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                    filename: 'external.cto',
                }),
            ])
        );
        for (const ctoFile of response.body.model.ctoFiles) {
            expect(ctoFile.$class).toBe('org.accordproject.protocol@1.0.0.CtoFile');
        }
        const validationResult = await concertoValidation('SharedModel', {
            uri: 'https://models.accordproject.org/valid.cto',
            model: response.body.model
        });
        expect(validationResult.success).toBe(true);
    });

    it('should fetch an uppercase HTTPS uri through the allowlist instead of trusting the inline model', async () => {
        const mockCtoText = `
            namespace org.accordproject.valid@1.0.0
            concept ValidConcept {
                o String name
            }
        `;

        (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
            // buildValidatedUrl canonicalizes the outbound URL to lowercase https.
            if (url === 'https://models.accordproject.org/valid.cto') {
                return createMockResponse(mockCtoText);
            }
            return originalFetch(url, options);
        });

        const response = await request(app)
            .post('/sharedmodels')
            .send({
                uri: 'HTTPS://models.accordproject.org/valid.cto',
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [{
                        $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                        filename: 'evil.cto',
                        contents: 'namespace org.accordproject.attacker@1.0.0'
                    }]
                }
            });

        expect(response.status).toBe(200);
        expect(response.body.model.ctoFiles).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                    filename: 'external.cto',
                }),
            ])
        );
        expect(JSON.stringify(response.body.model)).not.toContain('org.accordproject.attacker');
    });

    it('should apply the SSRF allowlist to uppercase scheme spellings', async () => {
        const fetchMock = jest.fn();
        (global as any).fetch = fetchMock;

        const response = await request(app)
            .post('/sharedmodels')
            .send({ uri: 'HTTPS://evil-attacker.com/model.cto' });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Failed to fetch or parse external model safely.');
        expect(response.body.details).toContain('SSRF Prevention: Domain not in allowlist.');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('should reject URLs containing user credentials', async () => {
        const response = await request(app)
            .post('/sharedmodels')
            .send({ uri: 'https://evil.com@models.accordproject.org/safe.cto' });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe('Failed to fetch or parse external model safely.');
    });

    describe('non-string uri values', () => {
        it.each([
            ['a number', 123, 'number'],
            ['an object', { href: 'https://models.accordproject.org/safe.cto' }, 'object'],
            ['an array', ['https://models.accordproject.org/safe.cto'], 'array'],
            ['a boolean', true, 'boolean'],
        ])('rejects %s with a 400 instead of crashing', async (_label, uri, receivedType) => {
            const fetchMock = jest.fn();
            (global as any).fetch = fetchMock;

            const response = await request(app)
                .post('/sharedmodels')
                .send({ uri });

            expect(response.status).toBe(400);
            expect(response.body.error.code).toBe('INVALID_PAYLOAD');
            expect(response.body.error.details).toEqual({ field: 'uri', receivedType });
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('still passes a body without uri through to the CRUD router', async () => {
            const response = await request(app)
                .post('/sharedmodels')
                .send({ model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] } });

            expect(response.status).toBe(200);
            expect(response.body.success).toBe(true);
        });
    });

    describe('duplicate external uri pre-fetch check (#624)', () => {
        function createAppWithDb(db: any) {
            const dbApp = express();
            dbApp.use(express.json());
            dbApp.use((_req, res, next) => {
                res.locals.db = db;
                next();
            });
            dbApp.use('/sharedmodels', sharedModelsRouter);
            dbApp.use(globalErrorHandler);
            return dbApp;
        }

        function createMockDb(rows: unknown[] | Error) {
            const limit = rows instanceof Error
                ? jest.fn<any>().mockRejectedValue(rows)
                : jest.fn<any>().mockResolvedValue(rows);
            return {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                limit,
            };
        }

        it('returns 409 DUPLICATE_RESOURCE without fetching when an allowlisted uri already exists', async () => {
            const fetchMock = jest.fn();
            (global as any).fetch = fetchMock;
            const db = createMockDb([{ id: 1 }]);

            const response = await request(createAppWithDb(db))
                .post('/sharedmodels')
                .send({ uri: 'https://models.accordproject.org/existing.cto' });

            expect(response.status).toBe(409);
            expect(response.body.error.code).toBe('DUPLICATE_RESOURCE');
            expect(db.select).toHaveBeenCalledTimes(1);
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('fetches and forwards when an allowlisted uri does not exist yet', async () => {
            const mockCtoText = `
                namespace org.accordproject.fresh@1.0.0
                concept FreshConcept {
                    o String name
                }
            `;
            const fetchMock = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
                if (url === 'https://models.accordproject.org/fresh.cto') {
                    return createMockResponse(mockCtoText);
                }
                return originalFetch(url, options);
            });
            (global as any).fetch = fetchMock;
            const db = createMockDb([]);

            const response = await request(createAppWithDb(db))
                .post('/sharedmodels')
                .send({ uri: 'https://models.accordproject.org/fresh.cto' });

            expect(response.status).toBe(200);
            expect(response.body.success).toBe(true);
            expect(db.select).toHaveBeenCalledTimes(1);
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it('rejects disallowed URLs without querying the DB or fetching', async () => {
            const fetchMock = jest.fn();
            (global as any).fetch = fetchMock;
            const db = createMockDb([{ id: 1 }]);

            const response = await request(createAppWithDb(db))
                .post('/sharedmodels')
                .send({ uri: 'https://evil-attacker.com/model.cto' });

            expect(response.status).toBe(400);
            expect(response.body.error).toBe('Failed to fetch or parse external model safely.');
            expect(db.select).not.toHaveBeenCalled();
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('propagates DB lookup failures as 500 instead of masking them as fetch errors', async () => {
            const fetchMock = jest.fn();
            (global as any).fetch = fetchMock;
            const db = createMockDb(new Error('db connection lost'));

            const response = await request(createAppWithDb(db))
                .post('/sharedmodels')
                .send({ uri: 'https://models.accordproject.org/check.cto' });

            expect(response.status).toBe(500);
            expect(db.select).toHaveBeenCalledTimes(1);
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });

    describe('external model fan-out and cumulative byte budgets', () => {
        it('aborts POST /sharedmodels when transitive imports exceed the per-operation file cap', async () => {
            const totalImports = MAX_EXTERNAL_MODEL_FILES + 5;
            const importLines = Array.from({ length: totalImports }, (_, i) =>
                `import org.accordproject.dep${i}@1.0.0.Dep${i} from https://models.accordproject.org/dep-${i}.cto`
            ).join('\n');
            const rootCto = `
                namespace org.accordproject.fanout@1.0.0
                ${importLines}
                concept RootConcept { o String name }
            `;

            const fetchMock = jest.fn().mockImplementation(async (url: any): Promise<any> => {
                if (url === 'https://models.accordproject.org/fanout.cto') {
                    return createMockResponse(rootCto);
                }
                const match = /dep-(\d+)\.cto$/.exec(String(url));
                if (match) {
                    const idx = match[1];
                    return createMockResponse(`
                        namespace org.accordproject.dep${idx}@1.0.0
                        concept Dep${idx} { o String id }
                    `);
                }
                throw new Error(`Unexpected URL: ${url}`);
            });
            (global as any).fetch = fetchMock;

            const response = await request(app)
                .post('/sharedmodels')
                .send({ uri: 'https://models.accordproject.org/fanout.cto' });

            expect(response.status).toBe(400);
            expect(response.body.error).toBe('Failed to fetch or parse external model safely.');
            expect(response.body.details).toContain(
                `External model fetch limit exceeded: maximum of ${MAX_EXTERNAL_MODEL_FILES} files per operation.`
            );
            // Root fetch + transitive fetches must never exceed MAX_EXTERNAL_MODEL_FILES
            expect(fetchMock).toHaveBeenCalledTimes(MAX_EXTERNAL_MODEL_FILES);
        });

        it('aborts POST /sharedmodels when cumulative downloaded bytes exceed the operation ceiling', async () => {
            // Each model is ~950 KB (under the 1 MB per-file cap), so 12 files exceed the 10 MB cumulative cap.
            const depCount = 12;
            const padding = 'a'.repeat(950 * 1024);
            const importLines = Array.from({ length: depCount }, (_, i) =>
                `import org.accordproject.big${i}@1.0.0.Big${i} from https://models.accordproject.org/big-${i}.cto`
            ).join('\n');
            const rootCto = `
                namespace org.accordproject.bigroot@1.0.0
                ${importLines}
                concept BigRoot { o String name }
            `;

            const fetchMock = jest.fn().mockImplementation(async (url: any): Promise<any> => {
                if (url === 'https://models.accordproject.org/bigroot.cto') {
                    return createMockResponse(rootCto);
                }
                const match = /big-(\d+)\.cto$/.exec(String(url));
                if (match) {
                    const idx = match[1];
                    const body = `/* ${padding} */\nnamespace org.accordproject.big${idx}@1.0.0\nconcept Big${idx} { o String id }`;
                    return {
                        ok: true,
                        text: async () => body,
                        headers: { get: (name: string): string | null => name === 'content-length' ? String(Buffer.byteLength(body, 'utf8')) : null },
                        body: {
                            getReader: () => {
                                let readCount = 0;
                                return {
                                    read: async () => {
                                        if (readCount++ === 0) {
                                            return { done: false, value: new TextEncoder().encode(body) };
                                        }
                                        return { done: true };
                                    },
                                    cancel: async () => {},
                                };
                            },
                        },
                    };
                }
                throw new Error(`Unexpected URL: ${url}`);
            });
            (global as any).fetch = fetchMock;

            const response = await request(app)
                .post('/sharedmodels')
                .send({ uri: 'https://models.accordproject.org/bigroot.cto' });

            expect(response.status).toBe(400);
            expect(response.body.error).toBe('Failed to fetch or parse external model safely.');
            expect(response.body.details).toContain(
                `External model cumulative size limit exceeded: maximum of ${MAX_EXTERNAL_MODEL_TOTAL_BYTES} bytes per operation.`
            );
        });

        it('keeps budgets isolated across concurrent POST /sharedmodels requests', async () => {
            // Each request fetches 1 root + 30 transitive models = 31 files; two concurrent requests = 62 > 50.
            const depCount = 30;
            const makeRoot = (tag: string) => {
                const imports = Array.from({ length: depCount }, (_, i) =>
                    `import org.accordproject.${tag}dep${i}@1.0.0.Dep${i} from https://models.accordproject.org/${tag}-dep-${i}.cto`
                ).join('\n');
                return `
                    namespace org.accordproject.${tag}root@1.0.0
                    ${imports}
                    concept Root { o String name }
                `;
            };

            (global as any).fetch = jest.fn().mockImplementation(async (url: any): Promise<any> => {
                await new Promise((resolve) => setTimeout(resolve, 2));
                const urlStr = String(url);
                if (urlStr === 'https://models.accordproject.org/reqa-root.cto') {
                    return createMockResponse(makeRoot('reqa'));
                }
                if (urlStr === 'https://models.accordproject.org/reqb-root.cto') {
                    return createMockResponse(makeRoot('reqb'));
                }
                const match = /\/(reqa|reqb)-dep-(\d+)\.cto$/.exec(urlStr);
                if (match) {
                    const [, tag, idx] = match;
                    return createMockResponse(`
                        namespace org.accordproject.${tag}dep${idx}@1.0.0
                        concept Dep${idx} { o String id }
                    `);
                }
                throw new Error(`Unexpected URL: ${urlStr}`);
            });

            const [resA, resB] = await Promise.all([
                request(app).post('/sharedmodels').send({ uri: 'https://models.accordproject.org/reqa-root.cto' }),
                request(app).post('/sharedmodels').send({ uri: 'https://models.accordproject.org/reqb-root.cto' }),
            ]);

            expect(resA.status).toBe(200);
            expect(resB.status).toBe(200);
        });

        it('enforces custom budget limits when SecureFileLoader is used directly', async () => {
            const fetchMock = jest.fn().mockImplementation(async (url: any): Promise<any> => {
                const match = /direct-(\d+)\.cto$/.exec(String(url));
                const idx = match ? match[1] : '0';
                return createMockResponse(`
                    namespace org.accordproject.direct${idx}@1.0.0
                    concept Direct${idx} { o String id }
                `);
            });
            (global as any).fetch = fetchMock;

            const mm = new ModelManager({ addMetamodel: true });
            const budget = new ExternalModelBudget({ maxFiles: 2, maxTotalBytes: MAX_EXTERNAL_MODEL_TOTAL_BYTES });
            const loader = new SecureFileLoader(mm, budget);

            await loader.load('https://models.accordproject.org/direct-1.cto', {});
            await loader.load('https://models.accordproject.org/direct-2.cto', {});
            await expect(loader.load('https://models.accordproject.org/direct-3.cto', {}))
                .rejects.toThrow('External model fetch limit exceeded: maximum of 2 files per operation.');
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });
    });
});
