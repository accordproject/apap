import { eq, inArray, sql } from 'drizzle-orm';
import { SharedModel, Template } from '../db/schema';
import type { DbExecutor } from '../db/client';
import { SharedModelImmutableError, SharedModelInUseError } from './errors';
import { sharedModelUriCandidates } from './templateUri';

type SharedModelRow = typeof SharedModel.$inferSelect;

/**
 * Deep-equality check used only to distinguish a no-op resend of the same
 * value from an actual attempted change, independent of object key order.
 * Mirrors templateService.ts's and agreementService.ts's deepEqual.
 */
function deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
        return false;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        return a.every((item, i) => deepEqual(item, b[i]));
    }
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    );
}

/**
 * Guard for the generic CRUD PUT route (see crud.ts's `guardUpdate` hook).
 * Because Templates reference SharedModels dynamically via
 * `templateModel.sharedModel`, mutating a SharedModel's `uri` or `model` in
 * place would silently alter immutable Templates and frozen Agreements (and
 * break Legal Context Protocol `atrHash` reproducibility). Mirrors
 * `assertTemplateContentImmutable`: serializer virtual keys (`$class`,
 * `$identifier`) are ignored and deep-equal no-op resends are permitted.
 */
export function assertSharedModelContentImmutable(
    existing: SharedModelRow,
    updates: Record<string, unknown>,
): void {
    for (const key of Object.keys(updates)) {
        if (key === '$class' || key === '$identifier') continue;
        if (deepEqual((existing as Record<string, unknown>)[key], updates[key])) continue;
        throw new SharedModelImmutableError(existing.id);
    }
}

/**
 * Guard for the generic CRUD DELETE route (see crud.ts's `guardDelete` hook).
 * Blocks deleting a SharedModel while any Template still references it via
 * `templateModel.sharedModel` (matching bare, `resource:...#`,
 * `encodeURIComponent`, and `encodeURI` spellings via
 * `sharedModelUriCandidates`).
 */
export async function assertSharedModelNotInUse(
    existing: SharedModelRow,
    db: DbExecutor,
): Promise<void> {
    const refCandidates = sharedModelUriCandidates(existing.uri);
    if (refCandidates.length === 0) {
        return;
    }

    const sharedModelRef = sql`${Template.templateModel}->>'sharedModel'`;
    const whereClause = refCandidates.length === 1
        ? eq(sharedModelRef, refCandidates[0])
        : inArray(sharedModelRef, refCandidates);

    const referencing = await db
        .select({ id: Template.id })
        .from(Template)
        .where(whereClause)
        .limit(1);

    if (referencing.length > 0) {
        throw new SharedModelInUseError(existing.id);
    }
}
