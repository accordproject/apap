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
import { eq, DrizzleQueryError } from 'drizzle-orm';
import { Template } from '../db/schema';
import { AuthenticatedPrincipal, DevelopmentPrincipal } from '../auth/types';
import {
    authorizeCrudCreate,
    authorizeCrudUpdate,
    createCrudResource,
    deleteCrudResource,
    getCrudResource,
    resourceNotFoundError,
    updateCrudResource,
} from './crudService';
import {
    AgreementNotFoundError,
    DuplicateResourceError,
    ServiceError,
    SharedModelNotFoundError,
    TemplateNotFoundError,
} from './errors';
import { createPolicyContext } from './policy';

function createMockDb() {
    const db: any = {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        for: jest.fn().mockReturnThis(),
        limit: jest.fn<any>().mockResolvedValue([]),
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        delete: jest.fn().mockReturnThis(),
        returning: jest.fn<any>().mockResolvedValue([]),
    };
    db.transaction = jest.fn((cb: any) => cb(db));
    return db;
}

function authContext(db: any, scopes: string[]) {
    return createPolicyContext(
        db,
        new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], scopes, {}),
    );
}

function devContext(db: any) {
    return createPolicyContext(db, new DevelopmentPrincipal());
}

describe('crudService', () => {
    describe('resourceNotFoundError', () => {
        it('returns typed 404 errors for known protocol types and NOT_FOUND otherwise', () => {
            expect(resourceNotFoundError('Agreement', '1')).toBeInstanceOf(AgreementNotFoundError);
            expect(resourceNotFoundError('Template', '2')).toBeInstanceOf(TemplateNotFoundError);
            expect(resourceNotFoundError('SharedModel', '3')).toBeInstanceOf(SharedModelNotFoundError);

            const fallback = resourceNotFoundError('Widget', '4');
            expect(fallback).toBeInstanceOf(ServiceError);
            expect(fallback.statusCode).toBe(404);
            expect(fallback.code).toBe('NOT_FOUND');
        });
    });

    describe('authorization enforcement', () => {
        it.each([
            ['Template', 'apap:templates:read', 'templates:read'],
            ['Agreement', 'apap:agreements:read', 'agreements:read'],
            ['SharedModel', 'apap:sharedmodels:read', 'sharedmodels:read'],
        ])('getCrudResource rejects %s read without %s before touching DB', async (typeName, requiredScope, action) => {
            const db = createMockDb();
            await expect(getCrudResource(authContext(db, []), {
                table: Template,
                typeName,
                identifier: '1',
                whereConditions: [eq(Template.id, 1)],
            })).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action, requiredScope },
            });
            expect(db.select).not.toHaveBeenCalled();
        });

        it.each([
            ['Template', 'apap:templates:write', 'templates:create'],
            ['Agreement', 'apap:agreements:write', 'agreements:create'],
            ['SharedModel', 'apap:sharedmodels:write', 'sharedmodels:create'],
        ])('createCrudResource & authorizeCrudCreate reject %s without %s before touching DB', async (typeName, requiredScope, action) => {
            const db = createMockDb();
            await expect(authorizeCrudCreate(authContext(db, []), typeName)).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action, requiredScope },
            });
            await expect(createCrudResource(authContext(db, []), {
                table: Template,
                typeName,
                values: { uri: 'apap://x' },
            })).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action, requiredScope },
            });
            expect(db.insert).not.toHaveBeenCalled();
        });

        it.each([
            ['Template', 'apap:templates:write', 'templates:update'],
            ['Agreement', 'apap:agreements:write', 'agreements:update'],
            ['SharedModel', 'apap:sharedmodels:write', 'sharedmodels:update'],
        ])('updateCrudResource & authorizeCrudUpdate reject %s without %s before touching DB', async (typeName, requiredScope, action) => {
            const db = createMockDb();
            await expect(authorizeCrudUpdate(authContext(db, []), typeName, '1')).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action, requiredScope },
            });
            await expect(updateCrudResource(authContext(db, []), {
                table: Template,
                typeName,
                identifier: '1',
                whereConditions: [eq(Template.id, 1)],
                values: { uri: 'apap://x' },
            })).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action, requiredScope },
            });
            expect(db.update).not.toHaveBeenCalled();
            expect(db.transaction).not.toHaveBeenCalled();
        });

        it.each([
            ['Template', 'apap:templates:write', 'templates:delete'],
            ['Agreement', 'apap:agreements:write', 'agreements:delete'],
            ['SharedModel', 'apap:sharedmodels:write', 'sharedmodels:delete'],
        ])('deleteCrudResource rejects %s without %s before touching DB', async (typeName, requiredScope, action) => {
            const db = createMockDb();
            await expect(deleteCrudResource(authContext(db, []), {
                table: Template,
                typeName,
                identifier: '1',
                whereConditions: [eq(Template.id, 1)],
            })).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action, requiredScope },
            });
            expect(db.delete).not.toHaveBeenCalled();
            expect(db.transaction).not.toHaveBeenCalled();
        });

        it('allows unmapped non-protocol test typeName without throwing', async () => {
            const db = createMockDb();
            db.limit.mockResolvedValueOnce([{ id: 1, name: 'widget' }]);
            const row = await getCrudResource(authContext(db, []), {
                table: Template,
                typeName: 'Widget',
                identifier: '1',
                whereConditions: [eq(Template.id, 1)],
            });
            expect(row).toEqual({ id: 1, name: 'widget' });
        });
    });

    describe('persistence, guards, and error mapping', () => {
        it('createCrudResource translates unique constraint violations to DuplicateResourceError', async () => {
            const db = createMockDb();
            const pgError = Object.assign(new Error('duplicate'), { code: '23505' });
            db.returning.mockRejectedValueOnce(new DrizzleQueryError('insert ...', [], pgError));

            await expect(createCrudResource(devContext(db), {
                table: Template,
                typeName: 'Template',
                values: { uri: 'apap://dup' },
            })).rejects.toBeInstanceOf(DuplicateResourceError);
        });

        it('updateCrudResource runs guardUpdate inside a FOR UPDATE transaction and skips update on rejection', async () => {
            const db = createMockDb();
            const existing = { id: 1, uri: 'apap://1' };
            db.limit.mockResolvedValueOnce([existing]);
            const guardUpdate = jest.fn(() => {
                throw new ServiceError('GUARD_REJECTED', 409, 'immutable');
            });

            await expect(updateCrudResource(authContext(db, ['apap:templates:write']), {
                table: Template,
                typeName: 'Template',
                identifier: '1',
                whereConditions: [eq(Template.id, 1)],
                values: { uri: 'apap://2' },
                guardUpdate,
            })).rejects.toMatchObject({ code: 'GUARD_REJECTED', statusCode: 409 });

            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
            expect(guardUpdate).toHaveBeenCalledWith(existing, { uri: 'apap://2' });
            expect(db.update).not.toHaveBeenCalled();
        });

        it('deleteCrudResource throws typed 404 when no row matches', async () => {
            const db = createMockDb();
            db.returning.mockResolvedValueOnce([]);

            await expect(deleteCrudResource(authContext(db, ['apap:agreements:write']), {
                table: Template,
                typeName: 'Agreement',
                identifier: '99',
                whereConditions: [eq(Template.id, 99)],
            })).rejects.toBeInstanceOf(AgreementNotFoundError);
        });
    });
});
