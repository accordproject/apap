import { createHash } from 'crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { Principal } from '../auth/types';
import type { Database, DatabaseTransaction, DbExecutor } from '../db/client';
import { TriggerExecutionReceipt as Receipt } from '../db/triggerReceiptSchema';
import { InvalidPayloadError, ServiceError, TriggerOperationConflictError } from './errors';

const FORMAT_VERSION = 1;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_REQUEST_DEPTH = 100;
const PRUNE_BATCH_SIZE = 1000;

interface ReceiptIdentity {
    agreementId: number;
    ownerKey: string;
    operationKey: string;
    requestFingerprint: string;
}

/** Canonicalize the submitted JSON, before any template-dependent defaults. */
function canonicalJson(value: unknown, depth = 0): string {
    if (depth <= MAX_REQUEST_DEPTH) {
        if (value === null || typeof value === 'string' || typeof value === 'boolean') {
            return JSON.stringify(value);
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            return Object.is(value, -0) ? '-0' : JSON.stringify(value);
        }
        if (Array.isArray(value)) {
            return '[' + Array.from(value, (item) => canonicalJson(item, depth + 1)).join(',') + ']';
        }
        if (typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
            const object = value as Record<string, unknown>;
            const fields = Object.keys(object).sort().map((key) =>
                JSON.stringify(key) + ':' + canonicalJson(object[key], depth + 1));
            return '{' + fields.join(',') + '}';
        }
    }
    throw new InvalidPayloadError('A keyed trigger requires JSON input with a maximum nesting depth of 100.');
}

export function prepareTriggerReceipt(
    principal: Principal,
    agreementId: number,
    operationKey: string,
    request: unknown,
): { identity: ReceiptIdentity; snapshot: unknown } {
    if (principal.isAuthenticated !== true || typeof principal.sub !== 'string' || !principal.sub ||
        (principal.orgId !== undefined && typeof principal.orgId !== 'string')) {
        throw new ServiceError('TRIGGER_OPERATION_IDENTITY_REQUIRED', 403,
            'A keyed trigger requires an authenticated principal with a stable identity.');
    }
    const ownerKey = JSON.stringify([principal.orgId ?? null, principal.sub]);
    if (Buffer.byteLength(ownerKey, 'utf8') > 1024) {
        throw new ServiceError('TRIGGER_OPERATION_IDENTITY_REQUIRED', 403,
            'The authenticated principal identity is too long for a keyed trigger.');
    }
    if (typeof operationKey !== 'string' || !operationKey.length ||
        operationKey.length > 128 || /[^A-Za-z0-9._~-]/.test(operationKey)) {
        throw new InvalidPayloadError('A trigger operation key must contain 1 to 128 URL-safe characters.');
    }
    const requestJson = canonicalJson(request);
    const requestFingerprint = createHash('sha256').update(requestJson).digest('hex');
    // Validate and execute from the same bytes used for the fingerprint, even
    // if the caller edits its object while the transaction waits for the lock.
    return {
        identity: { agreementId, ownerKey, operationKey, requestFingerprint },
        snapshot: JSON.parse(requestJson),
    };
}

/** An optimistic miss must be checked again under the agreement row lock before executing. */
export async function replayTriggerReceipt(db: DbExecutor, identity: ReceiptIdentity) {
    const [receipt] = await db.select({
        requestFingerprint: Receipt.requestFingerprint,
        formatVersion: Receipt.formatVersion,
        result: Receipt.result,
    }).from(Receipt).where(and(
        eq(Receipt.agreementId, identity.agreementId),
        eq(Receipt.ownerKey, identity.ownerKey),
        eq(Receipt.operationKey, identity.operationKey),
        gt(Receipt.expiresAt, sql`statement_timestamp()`),
    ));
    if (!receipt) {
        return undefined;
    }
    if (receipt.formatVersion !== FORMAT_VERSION) {
        throw new ServiceError('TRIGGER_RECEIPT_FORMAT_UNSUPPORTED', 500, 'The trigger receipt format is unsupported.');
    }
    if (receipt.requestFingerprint !== identity.requestFingerprint) {
        throw new TriggerOperationConflictError();
    }
    return receipt.result;
}

function snapshotResult(value: unknown): Record<string, unknown> {
    let encoded: string | undefined;
    try {
        encoded = JSON.stringify(value);
    } catch {
        throw new ServiceError('TRIGGER_RESULT_UNSTORABLE', 500, 'The trigger result could not be stored as JSON.');
    }
    if (!encoded?.startsWith('{')) {
        throw new ServiceError('TRIGGER_RESULT_UNSTORABLE', 500, 'The trigger result could not be stored as JSON.');
    }
    if (Buffer.byteLength(encoded, 'utf8') > MAX_RESULT_BYTES) {
        throw new ServiceError('TRIGGER_RESULT_TOO_LARGE', 422, 'The trigger result exceeds the receipt size limit.');
    }
    return JSON.parse(encoded);
}

export async function recordTriggerReceipt(tx: DatabaseTransaction, identity: ReceiptIdentity, triggerResult: unknown) {
    const result = snapshotResult(triggerResult);
    const outcome = {
        requestFingerprint: identity.requestFingerprint,
        formatVersion: FORMAT_VERSION,
        result,
        recordedAt: sql`statement_timestamp()`,
        expiresAt: sql`statement_timestamp() + interval '24 hours'`,
    };
    await tx.insert(Receipt).values({ ...identity, ...outcome }).onConflictDoUpdate({
        target: [Receipt.agreementId, Receipt.ownerKey, Receipt.operationKey],
        // Only an expired receipt can exist here, because writes take the agreement lock.
        set: outcome,
    });
    return result;
}

/** Delete one bounded batch. Concurrent pruners can skip each other's locked rows. */
export async function pruneTriggerReceipts(db: Database): Promise<number> {
    const expired = db.$with('expired_trigger_receipts').as(
        db.select({
            agreementId: Receipt.agreementId,
            ownerKey: Receipt.ownerKey,
            operationKey: Receipt.operationKey,
        }).from(Receipt)
            .where(lte(Receipt.expiresAt, sql`statement_timestamp()`))
            .orderBy(Receipt.expiresAt)
            .limit(PRUNE_BATCH_SIZE)
            .for('update', { skipLocked: true }),
    );
    const removed = await db.with(expired).delete(Receipt).where(sql`exists (
        select 1 from ${expired} where ${and(
            eq(Receipt.agreementId, expired.agreementId),
            eq(Receipt.ownerKey, expired.ownerKey),
            eq(Receipt.operationKey, expired.operationKey),
        )}
    )`).returning({ agreementId: Receipt.agreementId });
    return removed.length;
}
