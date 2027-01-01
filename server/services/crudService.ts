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

import { and, SQL } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { isUniqueViolation } from '../db/errors';
import {
    AgreementNotFoundError,
    DuplicateResourceError,
    ServiceError,
    SharedModelNotFoundError,
    TemplateNotFoundError,
} from './errors';
import { authorize, type PolicyAction, type PolicyContext, type PolicyResource } from './policy';

interface CrudPolicyMapping {
    readonly itemResource: PolicyResource['type'];
    readonly collectionResource: PolicyResource['type'];
    readonly read: PolicyAction;
    readonly create: PolicyAction;
    readonly update: PolicyAction;
    readonly delete: PolicyAction;
}

const CRUD_POLICY_BY_TYPE: Readonly<Record<string, CrudPolicyMapping>> = {
    Template: {
        itemResource: 'template',
        collectionResource: 'template-collection',
        read: 'templates:read',
        create: 'templates:create',
        update: 'templates:update',
        delete: 'templates:delete',
    },
    Agreement: {
        itemResource: 'agreement',
        collectionResource: 'agreement-collection',
        read: 'agreements:read',
        create: 'agreements:create',
        update: 'agreements:update',
        delete: 'agreements:delete',
    },
    SharedModel: {
        itemResource: 'sharedmodel',
        collectionResource: 'sharedmodel-collection',
        read: 'sharedmodels:read',
        create: 'sharedmodels:create',
        update: 'sharedmodels:update',
        delete: 'sharedmodels:delete',
    },
};

/**
 * The typed 404 for a `/:id` route that matched no row, so single-resource reads, updates
 * and deletes answer with the same `{ error: { code, message, details } }` body as the
 * service routes (for example `GET /agreements/:id/terms` gives `AGREEMENT_NOT_FOUND`).
 */
export function resourceNotFoundError(typeName: string, identifier: string): ServiceError {
    switch (typeName) {
        case 'Agreement':
            return new AgreementNotFoundError(identifier);
        case 'Template':
            return new TemplateNotFoundError(identifier);
        case 'SharedModel':
            return new SharedModelNotFoundError(identifier);
        default:
            return new ServiceError('NOT_FOUND', 404, `${typeName} not found: ${identifier}`, { identifier });
    }
}

async function authorizeCrudAction(
    context: PolicyContext,
    typeName: string,
    operation: 'read' | 'create' | 'update' | 'delete',
    resourceId?: string | number,
): Promise<void> {
    const mapping = CRUD_POLICY_BY_TYPE[typeName];
    if (!mapping) {
        return;
    }
    const resourceType = operation === 'create' ? mapping.collectionResource : mapping.itemResource;
    await authorize(context, mapping[operation], {
        type: resourceType,
        ...(resourceId !== undefined ? { id: resourceId } : {}),
    });
}

/**
 * Authorizes and loads a single CRUD resource matching `whereConditions`.
 */
export async function getCrudResource<T extends PgTable<any>>(
    context: PolicyContext,
    opts: {
        table: T;
        typeName: string;
        identifier: string;
        whereConditions: readonly SQL[];
    },
): Promise<any> {
    await authorizeCrudAction(context, opts.typeName, 'read', opts.identifier);
    const db = context.db as any;
    const result = await db
        .select()
        .from(opts.table)
        .where(and(...opts.whereConditions))
        .limit(1);

    if (!result.length) {
        throw resourceNotFoundError(opts.typeName, opts.identifier);
    }

    return result[0];
}

/**
 * Authorizes a create operation on `typeName` before validation or persistence.
 */
export async function authorizeCrudCreate(
    context: PolicyContext,
    typeName: string,
): Promise<void> {
    await authorizeCrudAction(context, typeName, 'create');
}

/**
 * Authorizes and inserts a new CRUD resource row, mapping unique constraint
 * violations to `DuplicateResourceError`.
 */
export async function createCrudResource<T extends PgTable<any>>(
    context: PolicyContext,
    opts: {
        table: T;
        typeName: string;
        values: Record<string, any>;
    },
): Promise<any> {
    await authorizeCrudAction(context, opts.typeName, 'create');
    const db = context.db as any;
    try {
        const inserted = await db
            .insert(opts.table)
            .values(opts.values)
            .returning();
        return inserted[0];
    } catch (error: any) {
        if (!(error instanceof ServiceError) && isUniqueViolation(error)) {
            throw new DuplicateResourceError(opts.typeName, error);
        }
        throw error;
    }
}

/**
 * Authorizes an update operation on `typeName` before validation or persistence.
 */
export async function authorizeCrudUpdate(
    context: PolicyContext,
    typeName: string,
    identifier: string,
): Promise<void> {
    await authorizeCrudAction(context, typeName, 'update', identifier);
}

/**
 * Authorizes and updates a single CRUD resource row (running `guardUpdate`
 * inside a `FOR UPDATE` transaction when configured).
 */
export async function updateCrudResource<T extends PgTable<any>>(
    context: PolicyContext,
    opts: {
        table: T;
        typeName: string;
        identifier: string;
        whereConditions: readonly SQL[];
        values: Record<string, any>;
        guardUpdate?: (existing: any, body: any) => void | Promise<void>;
    },
): Promise<any> {
    await authorizeCrudAction(context, opts.typeName, 'update', opts.identifier);
    const db = context.db as any;
    let updated;
    try {
        if (opts.guardUpdate) {
            const guardUpdate = opts.guardUpdate;
            // Lock the row with FOR UPDATE so concurrent PUTs cannot bypass guardUpdate (TOCTOU).
            updated = await db.transaction(async (tx: any) => {
                const existingRows = await tx
                    .select()
                    .from(opts.table)
                    .where(and(...opts.whereConditions))
                    .for('update')
                    .limit(1);
                if (existingRows.length > 0) {
                    await guardUpdate(existingRows[0], opts.values);
                }
                return tx
                    .update(opts.table)
                    .set(opts.values)
                    .where(and(...opts.whereConditions))
                    .returning();
            });
        } else {
            updated = await db
                .update(opts.table)
                .set(opts.values)
                .where(and(...opts.whereConditions))
                .returning();
        }
    } catch (error: any) {
        if (!(error instanceof ServiceError) && isUniqueViolation(error)) {
            throw new DuplicateResourceError(opts.typeName, error);
        }
        throw error;
    }

    if (!updated.length) {
        throw resourceNotFoundError(opts.typeName, opts.identifier);
    }

    return updated[0];
}

/**
 * Authorizes and deletes a single CRUD resource row (running `guardDelete`
 * inside a `FOR UPDATE` transaction when configured).
 */
export async function deleteCrudResource<T extends PgTable<any>>(
    context: PolicyContext,
    opts: {
        table: T;
        typeName: string;
        identifier: string;
        whereConditions: readonly SQL[];
        guardDelete?: (existing: any, db: any) => void | Promise<void>;
    },
): Promise<void> {
    await authorizeCrudAction(context, opts.typeName, 'delete', opts.identifier);
    const db = context.db as any;
    let result;
    if (opts.guardDelete) {
        const guardDelete = opts.guardDelete;
        // Lock the row with FOR UPDATE and pass tx to guardDelete so cross-table
        // reference checks stay consistent with the locked row.
        result = await db.transaction(async (tx: any) => {
            const existingRows = await tx
                .select()
                .from(opts.table)
                .where(and(...opts.whereConditions))
                .for('update')
                .limit(1);
            if (existingRows.length > 0) {
                await guardDelete(existingRows[0], tx);
            }
            return tx
                .delete(opts.table)
                .where(and(...opts.whereConditions))
                .returning();
        });
    } else {
        result = await db
            .delete(opts.table)
            .where(and(...opts.whereConditions))
            .returning();
    }

    if (!result.length) {
        throw resourceNotFoundError(opts.typeName, opts.identifier);
    }
}
