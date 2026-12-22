import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import sharedModelsRouter from './sharedmodels';
import { globalErrorHandler } from '../middleware/errorHandler';

// Deliberately does NOT mock ../services/sharedModelService or ./crud so this
// verifies the real wiring of guardUpdate/guardDelete inside buildCrudRouter
// (including SELECT ... FOR UPDATE transactions and virtual $class/$identifier
// handling from Concerto serialization).
jest.mock('./concertovalidation', () => ({
    concertoValidation: jest.fn<any>().mockImplementation((_typeName: string, body: unknown) =>
        Promise.resolve({
            success: true,
            data: {
                $class: 'org.accordproject.protocol@1.0.0.SharedModel',
                $identifier: (body as { uri?: string }).uri,
                ...(body as object),
            },
        }),
    ),
}));

const existing: Record<string, any> = {
    id: 1,
    uri: 'apap://models/lease-v1',
    model: {
        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
        ctoFiles: [
            {
                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                filename: 'lease.cto',
                contents: 'namespace org.example.lease@1.0.0',
            },
        ],
    },
};

function mockDb(opts: { row: Record<string, unknown> | null; referencingTemplates?: { id: number }[] }) {
    const referencingTemplates = opts.referencingTemplates ?? [];
    let selectCall = 0;

    const db: any = {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        for: jest.fn().mockReturnThis(),
        limit: jest.fn<any>().mockImplementation(() => {
            selectCall += 1;
            // First select locks the SharedModel row; second select (on DELETE)
            // checks for referencing Templates in assertSharedModelNotInUse.
            if (selectCall === 1) {
                return Promise.resolve(opts.row ? [opts.row] : []);
            }
            return Promise.resolve(referencingTemplates);
        }),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        delete: jest.fn().mockReturnThis(),
        returning: jest.fn<any>().mockResolvedValue(opts.row ? [opts.row] : []),
    };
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
    app.use('/sharedmodels', sharedModelsRouter);
    app.use(globalErrorHandler);
    return app;
}

function unchangedBody() {
    return {
        uri: existing.uri,
        model: existing.model,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
});

describe('PUT /sharedmodels/:id immutability guard', () => {
    it('rejects a modified model with 409 SHARED_MODEL_IMMUTABLE', async () => {
        const db = mockDb({ row: existing });
        const app = buildApp(db);

        const res = await request(app)
            .put('/sharedmodels/1')
            .send({
                uri: existing.uri,
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [
                        {
                            $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                            filename: 'lease.cto',
                            contents: 'namespace org.example.lease@2.0.0',
                        },
                    ],
                },
            });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SHARED_MODEL_IMMUTABLE');
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.for).toHaveBeenCalledWith('update');
        expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects a modified uri with 409 SHARED_MODEL_IMMUTABLE', async () => {
        const db = mockDb({ row: existing });
        const app = buildApp(db);

        const res = await request(app)
            .put('/sharedmodels/1')
            .send({
                uri: 'apap://models/lease-v2',
                model: existing.model,
            });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SHARED_MODEL_IMMUTABLE');
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.for).toHaveBeenCalledWith('update');
        expect(db.update).not.toHaveBeenCalled();
    });

    it('allows an unchanged resend even when serializer adds $class and $identifier', async () => {
        const db = mockDb({ row: existing });
        const app = buildApp(db);

        const res = await request(app).put('/sharedmodels/1').send(unchangedBody());

        expect(res.status).toBe(200);
        expect(res.body.uri).toBe(existing.uri);
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.for).toHaveBeenCalledWith('update');
        expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('returns 404 when the SharedModel does not exist', async () => {
        const db = mockDb({ row: null });
        const app = buildApp(db);

        const res = await request(app).put('/sharedmodels/999').send(unchangedBody());

        expect(res.status).toBe(404);
    });
});

describe('DELETE /sharedmodels/:id reference-integrity guard', () => {
    it('rejects deletion with 409 SHARED_MODEL_IN_USE when referenced by a Template', async () => {
        const db = mockDb({ row: existing, referencingTemplates: [{ id: 10 }] });
        const app = buildApp(db);

        const res = await request(app).delete('/sharedmodels/1');

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SHARED_MODEL_IN_USE');
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.for).toHaveBeenCalledWith('update');
        expect(db.delete).not.toHaveBeenCalled();
    });

    it('succeeds when no Template references the SharedModel', async () => {
        const db = mockDb({ row: existing, referencingTemplates: [] });
        const app = buildApp(db);

        const res = await request(app).delete('/sharedmodels/1');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'deleted' });
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.for).toHaveBeenCalledWith('update');
        expect(db.delete).toHaveBeenCalledTimes(1);
    });

    it('returns 404 when the SharedModel does not exist', async () => {
        const db = mockDb({ row: null });
        const app = buildApp(db);

        const res = await request(app).delete('/sharedmodels/999');

        expect(res.status).toBe(404);
        expect(db.select).toHaveBeenCalledTimes(1);
    });
});
