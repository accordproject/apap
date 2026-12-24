import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import templatesRouter from './templates';
import { concertoValidation } from './concertovalidation';
import { globalErrorHandler } from '../middleware/errorHandler';

// Regression for PUT /templates/:id. Unlike templates.immutability.test.ts,
// this file deliberately does NOT mock ../services/templateService: the bug is
// that the real guard rejected the serializer's virtual $class, so the route
// has to be exercised with the real assertTemplateContentImmutable.
//
// concertovalidation is mocked to reproduce serializer.toJSON(): it always
// prepends a top-level $class to the validated body. templatebuilder is
// mocked because the route's second validation half only needs to resolve.
jest.mock('./concertovalidation', () => ({
    concertoValidation: jest.fn<any>().mockImplementation((_typeName: string, body: unknown) =>
        Promise.resolve({
            success: true,
            data: { $class: 'org.accordproject.protocol@1.0.0.Template', ...(body as object) },
        }),
    ),
}));
jest.mock('./templatebuilder', () => ({
    templateFromDatabase: jest.fn<any>().mockResolvedValue({}),
    extractTemplateForDatabase: jest.fn(),
}));

const existing: Record<string, any> = {
    id: 1,
    uri: 'https://templates.example/a.cta',
    author: 'Accord Project',
    version: '0.1.0',
    license: 'Apache-2.0',
    description: 'same',
    hash: null,
    metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
    templateModel: {
        typeName: 'org.example.TemplateModel',
        model: {
            $class: 'org.accordproject.protocol@1.0.0.CtoModel',
            ctoFiles: [],
        },
    },
    text: { templateText: 'hello' },
};

function mockDb(row: Record<string, unknown> | null) {
    const db: any = {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        for: jest.fn().mockReturnThis(),
        limit: jest.fn<any>().mockResolvedValue(row ? [row] : []),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        returning: jest.fn<any>().mockResolvedValue(row ? [row] : []),
    };
    // Guarded PUT runs inside db.transaction(cb); hand the callback the same
    // mock so it behaves as its own transaction handle.
    db.transaction = jest.fn((cb: any) => cb(db));
    return db;
}

function buildApp(db: ReturnType<typeof mockDb>) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        res.locals.db = db;
        next();
    });
    app.use('/templates', templatesRouter);
    app.use(globalErrorHandler);
    return app;
}

// The body a client sends back after GET /templates/1, minus the server-owned
// id and hash. It includes the same content values as the stored row.
function unchangedBody() {
    const body: Record<string, unknown> = { ...existing };
    delete body.id;
    delete body.hash;
    return body;
}

describe('PUT /templates/:id with the real immutability guard', () => {
    it('accepts an unchanged full body even though the serializer adds $class', async () => {
        const db = mockDb(existing);
        const app = buildApp(db);

        const res = await request(app).put('/templates/1').send(unchangedBody());

        expect(res.status).toBe(200);
        expect(res.body.uri).toBe(existing.uri);
    });

    it('still rejects a real content change when the body carries $class', async () => {
        const db = mockDb(existing);
        const app = buildApp(db);

        const res = await request(app)
            .put('/templates/1')
            .send({ ...unchangedBody(), description: 'changed' });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('TEMPLATE_IMMUTABLE');
    });

    function mockConcertoDroppingNulls() {
        (concertoValidation as jest.Mock<any>).mockImplementationOnce((_typeName: string, body: unknown) => {
            const stripped = Object.fromEntries(
                Object.entries(body as Record<string, unknown>).filter(([, v]) => v !== null),
            );
            return Promise.resolve({
                success: true,
                data: { $class: 'org.accordproject.protocol@1.0.0.Template', ...stripped },
            });
        });
    }

    const existingWithOptionalFields: Record<string, any> = {
        ...existing,
        displayName: 'Late Delivery',
        description: 'same',
        keywords: ['one', 'two'],
        logo: null,
        logic: null,
        sampleRequest: null,
    };

    function unchangedFullBody() {
        const body: Record<string, unknown> = { ...existingWithOptionalFields };
        delete body.id;
        delete body.hash;
        return body;
    }

    it.each(['displayName', 'description', 'keywords'] as const)(
        'rejects explicit null for populated immutable field %s even when Concerto drops nulls',
        async (field) => {
            mockConcertoDroppingNulls();
            const db = mockDb(existingWithOptionalFields);
            const app = buildApp(db);

            const res = await request(app)
                .put('/templates/1')
                .send({ ...unchangedFullBody(), [field]: null });

            expect(res.status).toBe(409);
            expect(res.body.error.code).toBe('TEMPLATE_IMMUTABLE');
            expect(db.update).not.toHaveBeenCalled();
        },
    );

    it('keeps returning 200 when sending explicit null for columns that are already null', async () => {
        mockConcertoDroppingNulls();
        const db = mockDb(existingWithOptionalFields);
        const app = buildApp(db);

        const res = await request(app)
            .put('/templates/1')
            .send({
                ...unchangedFullBody(),
                logo: null,
                logic: null,
                sampleRequest: null,
            });

        expect(res.status).toBe(200);
        expect(db.update).toHaveBeenCalled();
        expect(db.set.mock.calls[0][0]).toMatchObject({
            logo: null,
            logic: null,
            sampleRequest: null,
        });
    });
});
