import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import templatesRouter from './templates';
import { globalErrorHandler } from '../middleware/errorHandler';

// Exercises DELETE /templates/:id through the real templatesRouter,
// deleteTemplateByCondition, and assertTemplateNotInUse. Unlike
// templates.immutability.test.ts, this file deliberately does NOT mock
// ../services/templateService.
jest.mock('./concertovalidation', () => ({
    concertoValidation: jest.fn<any>().mockResolvedValue({ success: true, data: {} }),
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
    description: 'template under test',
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

function mockDb(options: {
    row: Record<string, unknown> | null;
    referencingAgreements?: Array<{ id: number }>;
}) {
    let selectCallCount = 0;

    const db: any = {
        select: jest.fn().mockImplementation(() => {
            selectCallCount += 1;
            const currentSelect = selectCallCount;
            const chain: any = {
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn<any>().mockImplementation(() => {
                    // First select locks the Template row; second select checks Agreement references.
                    if (currentSelect === 1) {
                        return Promise.resolve(options.row ? [options.row] : []);
                    }
                    return Promise.resolve(options.referencingAgreements ?? []);
                }),
            };
            return chain;
        }),
        delete: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        returning: jest.fn<any>().mockResolvedValue(options.row ? [options.row] : []),
    };
    db.transaction = jest.fn((cb: any) => cb(db));
    return db;
}

function buildApp(db: ReturnType<typeof mockDb>) {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) => {
        res.locals.db = db;
        next();
    });
    app.use('/templates', templatesRouter);
    app.use(globalErrorHandler);
    return app;
}

describe('DELETE /templates/:id with the real delete service and in-use guard', () => {
    it('rejects deletion with 409 TEMPLATE_IN_USE when an Agreement references the Template', async () => {
        const db = mockDb({ row: existing, referencingAgreements: [{ id: 42 }] });
        const app = buildApp(db);

        const res = await request(app).delete('/templates/1');

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('TEMPLATE_IN_USE');
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.delete).not.toHaveBeenCalled();
    });

    it('deletes the template with 200 OK when no Agreement references it', async () => {
        const db = mockDb({ row: existing, referencingAgreements: [] });
        const app = buildApp(db);

        const res = await request(app).delete('/templates/1');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'deleted' });
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.delete).toHaveBeenCalledTimes(1);
    });

    it('returns 404 TEMPLATE_NOT_FOUND without checking Agreement references when missing', async () => {
        const db = mockDb({ row: null });
        const app = buildApp(db);

        const res = await request(app).delete('/templates/999');

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('TEMPLATE_NOT_FOUND');
        expect(db.select).toHaveBeenCalledTimes(1);
    });
});
