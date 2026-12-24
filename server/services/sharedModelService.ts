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

import { eq, asc, SQL, SQLWrapper, count } from 'drizzle-orm';
import { SharedModel } from '../db/schema';
import { isUniqueViolation } from '../db/errors';
import {
    DuplicateResourceError,
    ServiceError,
    SharedModelNotFoundError,
} from './errors';
import { authorize, type PolicyContext } from './policy';
import {
    assertSharedModelContentImmutable,
    assertSharedModelNotInUse,
} from './templateService';

type SharedModelRow = typeof SharedModel.$inferSelect;
type SharedModelInsert = typeof SharedModel.$inferInsert;

/**
 * Paginated list query for shared models. Bounds mirror `parseQueryParams`:
 * limit clamped 1..100, offset >= 0, defaulting to `asc(SharedModel.id)`.
 */
export async function listSharedModelsPaged(
    context: PolicyContext,
    opts: {
        whereClause?: SQL;
        orderClause?: SQLWrapper | null;
        limit: number;
        offset: number;
    },
): Promise<{ items: SharedModelRow[]; total: number }> {
    await authorize(context, 'sharedmodels:list', { type: 'sharedmodel-collection' });
    const { db } = context;
    const limit = Math.min(100, Math.max(1, opts.limit));
    const offset = Math.max(0, opts.offset);

    const [{ count: totalRow }] = await db
        .select({ count: count() })
        .from(SharedModel)
        .where(opts.whereClause);

    const orderClause: SQLWrapper = opts.orderClause ?? asc(SharedModel.id);
    const items = await db
        .select()
        .from(SharedModel)
        .where(opts.whereClause)
        .orderBy(orderClause as SQL<unknown>)
        .limit(limit)
        .offset(offset);

    return { items, total: totalRow };
}

/** Looks up a single shared model by numeric id. */
export async function getSharedModelById(context: PolicyContext, id: number): Promise<SharedModelRow> {
    await authorize(context, 'sharedmodels:read', { type: 'sharedmodel', id });
    const rows = await context.db.select().from(SharedModel).where(eq(SharedModel.id, id)).limit(1);
    if (rows.length === 0) throw new SharedModelNotFoundError(String(id));
    return rows[0];
}

/** Looks up a single shared model by URI. */
export async function getSharedModelByUri(context: PolicyContext, uri: string): Promise<SharedModelRow> {
    await authorize(context, 'sharedmodels:read', { type: 'sharedmodel', id: uri });
    const rows = await context.db.select().from(SharedModel).where(eq(SharedModel.uri, uri)).limit(1);
    if (rows.length === 0) throw new SharedModelNotFoundError(uri);
    return rows[0];
}

/**
 * Looks up a single shared model using a pre-validated identifier condition
 * (integer `id` or resource `uri` from `pathIdentifierCondition`).
 */
export async function getSharedModelByCondition(
    context: PolicyContext,
    identifier: string,
    condition: SQL,
): Promise<SharedModelRow> {
    await authorize(context, 'sharedmodels:read', { type: 'sharedmodel', id: identifier });
    const rows = await context.db.select().from(SharedModel).where(condition).limit(1);
    if (rows.length === 0) throw new SharedModelNotFoundError(identifier);
    return rows[0];
}

/** Creates a new shared model row and maps unique violations to DuplicateResourceError. */
export async function createSharedModel(
    context: PolicyContext,
    data: SharedModelInsert,
): Promise<SharedModelRow> {
    await authorize(context, 'sharedmodels:create', { type: 'sharedmodel', id: data.uri });
    try {
        const rows = await context.db.insert(SharedModel).values(data).returning();
        return rows[0];
    } catch (err: unknown) {
        if (!(err instanceof ServiceError) && isUniqueViolation(err)) {
            throw new DuplicateResourceError('SharedModel', err);
        }
        throw err;
    }
}

/**
 * Updates a shared model matching `condition` inside a transaction with a row lock,
 * enforcing `assertSharedModelContentImmutable` before writing.
 */
export async function updateSharedModel(
    context: PolicyContext,
    identifier: string,
    condition: SQL,
    data: Partial<SharedModelInsert>,
): Promise<SharedModelRow> {
    await authorize(context, 'sharedmodels:update', { type: 'sharedmodel', id: identifier });
    let updated: SharedModelRow[];
    try {
        updated = await context.db.transaction(async (tx) => {
            const existingRows = await tx
                .select()
                .from(SharedModel)
                .where(condition)
                .for('update')
                .limit(1);
            if (existingRows.length > 0) {
                assertSharedModelContentImmutable(existingRows[0], data as Record<string, unknown>);
            }
            return tx
                .update(SharedModel)
                .set(data)
                .where(condition)
                .returning();
        });
    } catch (err: unknown) {
        if (!(err instanceof ServiceError) && isUniqueViolation(err)) {
            throw new DuplicateResourceError('SharedModel', err);
        }
        throw err;
    }
    if (updated.length === 0) throw new SharedModelNotFoundError(identifier);
    return updated[0];
}

/**
 * Deletes a shared model matching `condition` inside a transaction with a row lock,
 * enforcing `assertSharedModelNotInUse` with the transaction handle before removal.
 */
export async function deleteSharedModel(
    context: PolicyContext,
    identifier: string,
    condition: SQL,
): Promise<void> {
    await authorize(context, 'sharedmodels:delete', { type: 'sharedmodel', id: identifier });
    const result = await context.db.transaction(async (tx) => {
        const existingRows = await tx
            .select()
            .from(SharedModel)
            .where(condition)
            .for('update')
            .limit(1);
        if (existingRows.length > 0) {
            await assertSharedModelNotInUse(existingRows[0], tx);
        }
        return tx
            .delete(SharedModel)
            .where(condition)
            .returning();
    });
    if (result.length === 0) throw new SharedModelNotFoundError(identifier);
}
