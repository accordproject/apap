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
        expect(response.body.model.ctoFiles).toHaveLength(1);
        expect(response.body.model.ctoFiles).toEqual([
            expect.objectContaining({
                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                filename: 'external.cto',
            }),
        ]);
        expect(response.body.model.ctoFiles.some((f: { filename: string }) => f.filename === 'concerto_decorator_1.0.0.cto')).toBe(false);
        const validationResult = await concertoValidation('SharedModel', {
            uri: 'https://models.accordproject.org/valid.cto',
            model: response.body.model
        });
        expect(validationResult.success).toBe(true);
    });

    it('keeps transitive imports while excluding Concerto built-in decorator models', async () => {
        const rootCto = `
            namespace org.accordproject.root@1.0.0
            import org.accordproject.dep@1.0.0.Dep from https://models.accordproject.org/dep.cto
            @template
            concept RootClause { o Dep dep }
        `;
        const depCto = `
            namespace org.accordproject.dep@1.0.0
            concept Dep { o String id }
        `;

        (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
            if (url === 'https://models.accordproject.org/root.cto') return createMockResponse(rootCto);
            if (url === 'https://models.accordproject.org/dep.cto') return createMockResponse(depCto);
            return originalFetch(url, options);
        });

        const response = await request(app)
            .post('/sharedmodels')
            .send({ uri: 'https://models.accordproject.org/root.cto' });

        expect(response.status).toBe(200);
        expect(response.body.model.ctoFiles).toEqual([
            expect.objectContaining({
                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                filename: 'external.cto',
            }),
            expect.objectContaining({
                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                filename: 'https://models.accordproject.org/dep.cto',
            }),
        ]);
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
});
