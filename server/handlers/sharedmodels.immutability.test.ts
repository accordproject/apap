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

import request from 'supertest';
import express from 'express';
import { describe, it, expect, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import sharedModelsRouter from './sharedmodels';
import { globalErrorHandler } from '../middleware/errorHandler';
import {
    assertSharedModelContentImmutable,
    assertSharedModelNotInUse,
} from '../services/templateService';
import { SharedModelImmutableError, SharedModelInUseError } from '../services/errors';

// Exercises PUT/DELETE /sharedmodels/:id through the real crud.ts router and
// real SharedModel immutability / reference-integrity guards. Only
// concertovalidation is mocked to mirror serializer.toJSON() (prepending $class
// and $identifier) without fetching external Concerto models over the network.
jest.mock('./concertovalidation', () => ({
    concertoValidation: jest.fn<any>().mockImplementation((_typeName: string, body: unknown) =>
        Promise.resolve({
            success: true,
            data: {
                $class: 'org.accordproject.protocol@1.0.0.SharedModel',
                $identifier: (body as Record<string, unknown>).uri,
                ...(body as object),
            },
        }),
    ),
}));

const existing: Record<string, any> = {
    id: 1,
    uri: 'apap://models/lease v1',
    model: {
        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
        ctoFiles: [
            {
                $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                filename: 'org.example.lease@1.0.0.cto',
                contents: 'namespace org.example.lease@1.0.0\nconcept Lease { o String id }\n',
            },
        ],
    },
};

function mockDb(options: {
    row: Record<string, unknown> | null;
    linkedTemplates?: Array<{ templateModel: unknown }>;
}) {
    const capturedWhereClauses: any[] = [];
    let selectCallCount = 0;

    const db: any = {
        select: jest.fn().mockImplementation(() => {
            selectCallCount += 1;
            const currentSelect = selectCallCount;
            const chain: any = {
                from: jest.fn().mockReturnThis(),
                where: jest.fn((clause: any) => {
                    capturedWhereClauses.push(clause);
                    // First select locks the SharedModel row; second select reads the linked Templates.
                    return currentSelect === 1 ? chain : Promise.resolve(options.linkedTemplates ?? []);
                }),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn<any>().mockResolvedValue(options.row ? [options.row] : []),
            };
            return chain;
        }),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        delete: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        returning: jest.fn<any>().mockResolvedValue(options.row ? [options.row] : []),
        _capturedWhereClauses: capturedWhereClauses,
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

describe('PUT /sharedmodels/:id immutability guard', () => {
    it('accepts an unchanged full body even when the serializer adds $class and $identifier', async () => {
        const db = mockDb({ row: existing });
        const res = await request(buildApp(db)).put('/sharedmodels/1').send(unchangedBody());

        expect(res.status).toBe(200);
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(res.body.uri).toBe(existing.uri);
        expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('accepts an unchanged body with reordered object keys', async () => {
        const db = mockDb({ row: existing });
        const reorderedBody = {
            model: {
                ctoFiles: [
                    {
                        contents: existing.model.ctoFiles[0].contents,
                        filename: existing.model.ctoFiles[0].filename,
                        $class: existing.model.ctoFiles[0].$class,
                    },
                ],
                $class: existing.model.$class,
            },
            uri: existing.uri,
        };

        const res = await request(buildApp(db)).put('/sharedmodels/1').send(reorderedBody);

        expect(res.status).toBe(200);
        expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('rejects changing model contents with 409 SHARED_MODEL_IMMUTABLE', async () => {
        const db = mockDb({ row: existing });
        const mutatedModel = {
            ...existing.model,
            ctoFiles: [
                {
                    ...existing.model.ctoFiles[0],
                    contents: 'namespace org.example.lease@1.0.0\nconcept Lease { o Double amount }\n',
                },
            ],
        };

        const res = await request(buildApp(db))
            .put('/sharedmodels/1')
            .send({ uri: existing.uri, model: mutatedModel });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SHARED_MODEL_IMMUTABLE');
        expect(res.body.error.details).toEqual({ identifier: 1 });
        expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects changing uri with 409 SHARED_MODEL_IMMUTABLE', async () => {
        const db = mockDb({ row: existing });
        const res = await request(buildApp(db))
            .put('/sharedmodels/1')
            .send({ uri: 'apap://models/lease-v2', model: existing.model });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SHARED_MODEL_IMMUTABLE');
        expect(db.update).not.toHaveBeenCalled();
    });

    it('returns 404 without throwing SHARED_MODEL_IMMUTABLE when the SharedModel does not exist', async () => {
        const db = mockDb({ row: null });
        const res = await request(buildApp(db)).put('/sharedmodels/999').send(unchangedBody());

        expect(res.status).toBe(404);
        expect(db.transaction).toHaveBeenCalledTimes(1);
    });
});

describe('DELETE /sharedmodels/:id reference-integrity guard', () => {
    it.each([
        ['bare', 'apap://models/lease v1'],
        ['resource:...#', 'resource:org.accordproject.protocol@1.0.0.SharedModel#apap://models/lease v1'],
        ['encodeURIComponent', 'resource:org.accordproject.protocol@1.0.0.SharedModel#apap%3A%2F%2Fmodels%2Flease%20v1'],
        ['encodeURI', 'resource:org.accordproject.protocol@1.0.0.SharedModel#apap://models/lease%20v1'],
    ])('rejects deletion with 409 SHARED_MODEL_IN_USE when a Template references the SharedModel (%s)', async (_spelling, sharedModel) => {
        const db = mockDb({
            row: existing,
            linkedTemplates: [
                { templateModel: { typeName: 'org.example.Other', sharedModel: 'apap://models/other' } },
                { templateModel: { typeName: 'org.example.Lease', sharedModel } },
            ],
        });
        const res = await request(buildApp(db)).delete('/sharedmodels/1');

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('SHARED_MODEL_IN_USE');
        expect(res.body.error.details).toEqual({ identifier: 1 });
        expect(db.transaction).toHaveBeenCalledTimes(1);
        expect(db.delete).not.toHaveBeenCalled();
    });

    it('allows deletion when Templates link only to other SharedModels', async () => {
        const db = mockDb({
            row: existing,
            linkedTemplates: [
                { templateModel: { sharedModel: 'apap://models/lease v10' } },
                { templateModel: { sharedModel: null } },
                { templateModel: null },
            ],
        });
        const res = await request(buildApp(db)).delete('/sharedmodels/1');

        expect(res.status).toBe(200);
        expect(db.delete).toHaveBeenCalledTimes(1);
    });

    // `->>` decodes every string in the document, so one Template holding a \u0000 or an
    // unpaired surrogate escape would fail the query, and every DELETE, with a 500.
    it('finds linked Templates by the raw JSON text, without decoding it in Postgres', async () => {
        const db = mockDb({ row: existing });
        await request(buildApp(db)).delete('/sharedmodels/1');

        const query = new PgDialect({ casing: 'snake_case' }).sqlToQuery(db._capturedWhereClauses[1]);
        expect(query.sql).toBe('"Template"."template_model"::text like \'%"sharedModel"%\'');
        expect(query.params).toEqual([]);
    });

    it('allows deletion when no Template references the SharedModel', async () => {
        const db = mockDb({ row: existing, linkedTemplates: [] });
        const res = await request(buildApp(db)).delete('/sharedmodels/1');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'deleted' });
        expect(db.delete).toHaveBeenCalledTimes(1);
    });

    it('returns 404 without querying templates when the SharedModel does not exist', async () => {
        const db = mockDb({ row: null });
        const res = await request(buildApp(db)).delete('/sharedmodels/999');

        expect(res.status).toBe(404);
        expect(db.select).toHaveBeenCalledTimes(1);
    });
});

describe('assertSharedModelContentImmutable & assertSharedModelNotInUse edge cases', () => {
    it('rejects adding an unexpected property value that differs from the stored row', () => {
        expect(() =>
            assertSharedModelContentImmutable(existing as any, { uri: existing.uri, model: null }),
        ).toThrow(SharedModelImmutableError);
    });

    it('ignores an empty update object and serializer virtuals', () => {
        expect(() => assertSharedModelContentImmutable(existing as any, {})).not.toThrow();
        expect(() =>
            assertSharedModelContentImmutable(existing as any, {
                $class: 'org.accordproject.protocol@1.0.0.SharedModel',
                $identifier: 'other',
            }),
        ).not.toThrow();
    });

    it('skips querying templates when existing.uri is empty', async () => {
        const select = jest.fn();
        await expect(
            assertSharedModelNotInUse({ id: 1, uri: '', model: {} } as any, { select } as any),
        ).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();
    });

    it('throws SharedModelInUseError directly when a referencing template row is found', async () => {
        const db: any = {
            select: jest.fn().mockReturnThis(),
            from: jest.fn().mockReturnThis(),
            where: jest.fn<any>().mockResolvedValue([{ templateModel: { sharedModel: existing.uri } }]),
        };

        await expect(assertSharedModelNotInUse(existing as any, db)).rejects.toThrow(
            SharedModelInUseError,
        );
    });
});
