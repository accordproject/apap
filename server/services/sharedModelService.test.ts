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

import { jest } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { SharedModel } from '../db/schema';
import {
    createSharedModel,
    deleteSharedModel,
    getSharedModelByCondition,
    getSharedModelById,
    getSharedModelByUri,
    listSharedModelsPaged,
    updateSharedModel,
} from './sharedModelService';
import {
    DuplicateResourceError,
    SharedModelImmutableError,
    SharedModelInUseError,
    SharedModelNotFoundError,
} from './errors';
import { AuthenticatedPrincipal, DevelopmentPrincipal } from '../auth/types';
import { createPolicyContext, registerAuthorizationPolicy } from './policy';

function modelRow(id: number, overrides: Record<string, unknown> = {}): any {
    return {
        id,
        uri: `apap://models/${id}`,
        model: {
            $class: 'org.accordproject.protocol@1.0.0.CtoModel',
            ctoFiles: [],
        },
        ...overrides,
    };
}

function createMockDb(options: {
    selectQueue?: any[][];
    insertResult?: any[];
    insertError?: unknown;
    updateResult?: any[];
    updateError?: unknown;
    deleteResult?: any[];
} = {}) {
    const queue = [...(options.selectQueue ?? [])];
    const db: any = {
        select: jest.fn().mockImplementation(() => {
            const rows = queue.shift() ?? [];
            const chain: any = {
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                orderBy: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockImplementation(() => chain),
                offset: jest.fn().mockImplementation(() => Promise.resolve(rows)),
                then: (onFulfilled: any, onRejected: any) =>
                    Promise.resolve(rows).then(onFulfilled, onRejected),
            };
            return chain;
        }),
        insert: jest.fn().mockImplementation(() => ({
            values: jest.fn().mockReturnValue({
                returning: jest.fn<any>().mockImplementation(() =>
                    options.insertError !== undefined
                        ? Promise.reject(options.insertError)
                        : Promise.resolve(options.insertResult ?? []),
                ),
            }),
        })),
        update: jest.fn().mockImplementation(() => ({
            set: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                    returning: jest.fn<any>().mockImplementation(() =>
                        options.updateError !== undefined
                            ? Promise.reject(options.updateError)
                            : Promise.resolve(options.updateResult ?? []),
                    ),
                }),
            }),
        })),
        delete: jest.fn().mockImplementation(() => ({
            where: jest.fn().mockReturnValue({
                returning: jest.fn<any>().mockResolvedValue(options.deleteResult ?? []),
            }),
        })),
    };
    db.transaction = jest.fn((cb: any) => cb(db));
    return db;
}

function devContext(db: any) {
    return createPolicyContext(db, new DevelopmentPrincipal());
}

describe('sharedModelService', () => {
    it('listSharedModelsPaged clamps limit/offset and returns items with total', async () => {
        const rows = [modelRow(1), modelRow(2)];
        const db = createMockDb({ selectQueue: [[{ count: 2 }], rows] });

        const result = await listSharedModelsPaged(devContext(db), { limit: 500, offset: -5 });

        expect(result).toEqual({ items: rows, total: 2 });
        expect(db.select).toHaveBeenCalledTimes(2);
    });

    it('getSharedModelById, getSharedModelByUri, and getSharedModelByCondition return rows or typed 404', async () => {
        const row = modelRow(1);
        await expect(getSharedModelById(devContext(createMockDb({ selectQueue: [[row]] })), 1)).resolves.toEqual(row);
        await expect(getSharedModelByUri(devContext(createMockDb({ selectQueue: [[row]] })), row.uri)).resolves.toEqual(row);
        await expect(
            getSharedModelByCondition(devContext(createMockDb({ selectQueue: [[row]] })), '1', eq(SharedModel.id, 1)),
        ).resolves.toEqual(row);

        await expect(getSharedModelById(devContext(createMockDb({ selectQueue: [[]] })), 99))
            .rejects.toThrow(SharedModelNotFoundError);
        await expect(getSharedModelByUri(devContext(createMockDb({ selectQueue: [[]] })), 'apap://missing'))
            .rejects.toThrow(SharedModelNotFoundError);
        await expect(
            getSharedModelByCondition(devContext(createMockDb({ selectQueue: [[]] })), '99', eq(SharedModel.id, 99)),
        ).rejects.toThrow(SharedModelNotFoundError);
    });

    it('createSharedModel inserts and maps unique violations to DuplicateResourceError', async () => {
        const row = modelRow(1);
        const created = await createSharedModel(devContext(createMockDb({ insertResult: [row] })), row);
        expect(created).toEqual(row);

        const dupDb = createMockDb({ insertError: { code: '23505' } });
        await expect(createSharedModel(devContext(dupDb), row)).rejects.toThrow(DuplicateResourceError);
    });

    it('updateSharedModel locks the row, enforces immutability, handles not-found and duplicates', async () => {
        const existing = modelRow(1);
        const okDb = createMockDb({ selectQueue: [[existing]], updateResult: [existing] });
        await expect(
            updateSharedModel(devContext(okDb), '1', eq(SharedModel.id, 1), existing),
        ).resolves.toEqual(existing);
        expect(okDb.transaction).toHaveBeenCalledTimes(1);

        const immutableDb = createMockDb({ selectQueue: [[existing]] });
        await expect(
            updateSharedModel(devContext(immutableDb), '1', eq(SharedModel.id, 1), { uri: 'apap://changed' }),
        ).rejects.toThrow(SharedModelImmutableError);

        const missingDb = createMockDb({ selectQueue: [[]], updateResult: [] });
        await expect(
            updateSharedModel(devContext(missingDb), '99', eq(SharedModel.id, 99), existing),
        ).rejects.toThrow(SharedModelNotFoundError);

        const dupDb = createMockDb({ selectQueue: [[existing]], updateError: { code: '23505' } });
        await expect(
            updateSharedModel(devContext(dupDb), '1', eq(SharedModel.id, 1), existing),
        ).rejects.toThrow(DuplicateResourceError);
    });

    it('deleteSharedModel locks the row, blocks deletion when referenced, and handles not-found', async () => {
        const existing = modelRow(1);
        const okDb = createMockDb({ selectQueue: [[existing], []], deleteResult: [existing] });
        await expect(
            deleteSharedModel(devContext(okDb), '1', eq(SharedModel.id, 1)),
        ).resolves.toBeUndefined();
        expect(okDb.transaction).toHaveBeenCalledTimes(1);

        const inUseDb = createMockDb({
            selectQueue: [[existing], [{ templateModel: { sharedModel: existing.uri } }]],
        });
        await expect(
            deleteSharedModel(devContext(inUseDb), '1', eq(SharedModel.id, 1)),
        ).rejects.toThrow(SharedModelInUseError);

        const missingDb = createMockDb({ selectQueue: [[]], deleteResult: [] });
        await expect(
            deleteSharedModel(devContext(missingDb), '99', eq(SharedModel.id, 99)),
        ).rejects.toThrow(SharedModelNotFoundError);
    });

    it('forwards PolicyContext through the central authorization policy', async () => {
        const authorizeMock = jest.fn<() => void>();
        const restore = registerAuthorizationPolicy({ authorize: authorizeMock });
        const db = createMockDb({ selectQueue: [[modelRow(1)]] });
        const context = createPolicyContext(
            db,
            new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], ['apap:sharedmodels:read'], {}),
        );

        try {
            await getSharedModelByCondition(context, '1', eq(SharedModel.id, 1));
            expect(authorizeMock).toHaveBeenCalledWith(
                context,
                'sharedmodels:read',
                { type: 'sharedmodel', id: '1' },
            );
        } finally {
            restore();
        }
    });
});
