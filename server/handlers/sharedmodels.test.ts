import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import sharedModelsRouter from './sharedmodels';
import { concertoValidation } from './concertovalidation';
import { globalErrorHandler } from '../middleware/errorHandler';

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

    describe('inline ctoFiles validation and SSRF protection', () => {
        it('accepts valid inline ctoFiles that compile cleanly in ModelManager', async () => {
            const response = await request(app)
                .post('/sharedmodels')
                .send({
                    uri: 'apap://sharedmodels/valid-inline',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [
                            {
                                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                                filename: 'valid.cto',
                                contents: 'namespace org.example.inline@1.0.0\nconcept Item { o String id }',
                            },
                        ],
                    },
                });

            expect(response.status).toBe(200);
            expect(response.body.success).toBe(true);
        });

        it('rejects inline ctoFiles with invalid CTO syntax with 422 VALIDATION_ERROR', async () => {
            const response = await request(app)
                .post('/sharedmodels')
                .send({
                    uri: 'apap://sharedmodels/bad-syntax',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [
                            {
                                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                                filename: 'broken.cto',
                                contents: 'this is not valid concerto syntax',
                            },
                        ],
                    },
                });

            expect(response.status).toBe(422);
            expect(response.body.error.code).toBe('VALIDATION_ERROR');
        });

        it('rejects inline ctoFiles entries with empty contents with 400 INVALID_PAYLOAD', async () => {
            const response = await request(app)
                .post('/sharedmodels')
                .send({
                    uri: 'apap://sharedmodels/empty-cto',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [
                            {
                                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                                filename: 'empty.cto',
                                contents: '   ',
                            },
                        ],
                    },
                });

            expect(response.status).toBe(400);
            expect(response.body.error.code).toBe('INVALID_PAYLOAD');
        });

        it.each([
            'https://evil-attacker.com/malicious.cto',
            'http://127.0.0.1:8080/secret.cto',
        ])('blocks inline ctoFiles importing from disallowed URL %s without calling fetch', async (badImportUrl) => {
            const fetchMock = jest.fn();
            (global as any).fetch = fetchMock;

            const response = await request(app)
                .post('/sharedmodels')
                .send({
                    uri: 'apap://sharedmodels/ssrf-inline',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [
                            {
                                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                                filename: 'evil.cto',
                                contents: `namespace org.example.ssrf@1.0.0\nimport org.evil@1.0.0.Secret from ${badImportUrl}\nconcept Holder { o Secret s }`,
                            },
                        ],
                    },
                });

            expect(response.status).toBe(422);
            expect(response.body.error.code).toBe('VALIDATION_ERROR');
            expect(JSON.stringify(response.body.error.details)).toContain('SSRF Prevention');
            expect(fetchMock).not.toHaveBeenCalled();
        });

        it('resolves allowlisted external imports in inline ctoFiles through SecureFileLoader', async () => {
            (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
                if (url === 'https://models.accordproject.org/dep.cto') {
                    return createMockResponse('namespace org.accordproject.dep@1.0.0\nconcept Dep { o String label }');
                }
                return originalFetch(url, options);
            });

            const response = await request(app)
                .post('/sharedmodels')
                .send({
                    uri: 'apap://sharedmodels/valid-import',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [
                            {
                                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                                filename: 'main.cto',
                                contents: 'namespace org.example.validimport@1.0.0\nimport org.accordproject.dep@1.0.0.Dep from https://models.accordproject.org/dep.cto\nconcept Wrapper { o Dep dep }',
                            },
                        ],
                    },
                });

            expect(response.status).toBe(200);
            expect(response.body.success).toBe(true);
        });
    });
});
