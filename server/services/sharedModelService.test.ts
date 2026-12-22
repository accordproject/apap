import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
    assertSharedModelContentImmutable,
    assertSharedModelNotInUse,
} from './sharedModelService';
import { SharedModelImmutableError, SharedModelInUseError } from './errors';

function createMockDb(returnRows: unknown[] = []) {
    const db: any = {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        limit: jest.fn<any>().mockResolvedValue(returnRows),
    };
    return db;
}

const existingSharedModel = {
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

describe('assertSharedModelContentImmutable', () => {
    it('allows a no-op resend with identical uri and model', () => {
        expect(() =>
            assertSharedModelContentImmutable(existingSharedModel, {
                uri: existingSharedModel.uri,
                model: existingSharedModel.model,
            }),
        ).not.toThrow();
    });

    it('allows a no-op resend regardless of object key order', () => {
        expect(() =>
            assertSharedModelContentImmutable(existingSharedModel, {
                model: {
                    ctoFiles: [
                        {
                            contents: 'namespace org.example.lease@1.0.0',
                            filename: 'lease.cto',
                            $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                        },
                    ],
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                },
                uri: existingSharedModel.uri,
            }),
        ).not.toThrow();
    });

    it('ignores serializer virtual keys $class and $identifier on no-op resends', () => {
        expect(() =>
            assertSharedModelContentImmutable(existingSharedModel, {
                $class: 'org.accordproject.protocol@1.0.0.SharedModel',
                $identifier: existingSharedModel.uri,
                uri: existingSharedModel.uri,
                model: existingSharedModel.model,
            }),
        ).not.toThrow();
    });

    it('rejects a changed uri with SharedModelImmutableError (409)', () => {
        expect(() =>
            assertSharedModelContentImmutable(existingSharedModel, {
                uri: 'apap://models/lease-v2',
                model: existingSharedModel.model,
            }),
        ).toThrow(SharedModelImmutableError);

        try {
            assertSharedModelContentImmutable(existingSharedModel, {
                uri: 'apap://models/lease-v2',
            });
            throw new Error('expected SharedModelImmutableError');
        } catch (err) {
            expect(err).toBeInstanceOf(SharedModelImmutableError);
            expect((err as SharedModelImmutableError).statusCode).toBe(409);
            expect((err as SharedModelImmutableError).code).toBe('SHARED_MODEL_IMMUTABLE');
            expect((err as SharedModelImmutableError).details).toEqual({ identifier: 1 });
        }
    });

    it('rejects a changed model with SharedModelImmutableError (409)', () => {
        expect(() =>
            assertSharedModelContentImmutable(existingSharedModel, {
                uri: existingSharedModel.uri,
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
            }),
        ).toThrow(SharedModelImmutableError);
    });
});

describe('assertSharedModelNotInUse', () => {
    let db: ReturnType<typeof createMockDb>;

    beforeEach(() => {
        db = createMockDb([]);
    });

    it('resolves when no Template references the SharedModel', async () => {
        await expect(assertSharedModelNotInUse(existingSharedModel, db)).resolves.toBeUndefined();
        expect(db.select).toHaveBeenCalledTimes(1);
        expect(db.limit).toHaveBeenCalledWith(1);
    });

    it('returns early without querying when uri is empty', async () => {
        await expect(
            assertSharedModelNotInUse({ ...existingSharedModel, uri: '' }, db),
        ).resolves.toBeUndefined();
        expect(db.select).not.toHaveBeenCalled();
    });

    it('throws SharedModelInUseError (409) when a Template references the SharedModel', async () => {
        db = createMockDb([{ id: 42 }]);

        try {
            await assertSharedModelNotInUse(existingSharedModel, db);
            throw new Error('expected SharedModelInUseError');
        } catch (err) {
            expect(err).toBeInstanceOf(SharedModelInUseError);
            expect((err as SharedModelInUseError).statusCode).toBe(409);
            expect((err as SharedModelInUseError).code).toBe('SHARED_MODEL_IN_USE');
            expect((err as SharedModelInUseError).details).toEqual({ identifier: 1 });
        }
    });

    it('queries templateModel.sharedModel across bare, resource, encodeURIComponent, and encodeURI spellings', async () => {
        const dialect = new PgDialect();
        const escapedRow = {
            ...existingSharedModel,
            uri: 'https://example.org/a%20b.cto?x=a%2Fb',
        };

        await assertSharedModelNotInUse(escapedRow, db);

        const compiled = dialect.sqlToQuery(db.where.mock.calls[0][0]);
        expect(compiled.sql).toContain("->>'sharedModel' in ($1, $2, $3, $4)");
        expect(compiled.params).toEqual([
            escapedRow.uri,
            `resource:org.accordproject.protocol@1.0.0.SharedModel#${escapedRow.uri}`,
            `resource:org.accordproject.protocol@1.0.0.SharedModel#${encodeURIComponent(escapedRow.uri)}`,
            `resource:org.accordproject.protocol@1.0.0.SharedModel#${encodeURI(escapedRow.uri)}`,
        ]);
    });

    it('matches resource-prefixed SharedModel URIs against exact, bare, and encoded Template references', async () => {
        const dialect = new PgDialect();
        const prefixedRow = {
            ...existingSharedModel,
            uri: 'resource:org.accordproject.protocol@1.0.0.SharedModel#lease v1',
        };

        await assertSharedModelNotInUse(prefixedRow, db);

        const compiled = dialect.sqlToQuery(db.where.mock.calls[0][0]);
        expect(compiled.params).toEqual([
            'resource:org.accordproject.protocol@1.0.0.SharedModel#lease v1',
            'lease v1',
            'resource:org.accordproject.protocol@1.0.0.SharedModel#lease%20v1',
        ]);
    });
});
