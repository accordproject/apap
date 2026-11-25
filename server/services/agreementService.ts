import { eq, or, asc, gt, SQL, SQLWrapper, count } from 'drizzle-orm';
import { Agreement, Template, AgreementInsertSchema } from '../db/schema';
import {
    AgreementNotFoundError,
    AgreementDuplicateError,
    AgreementConversionError,
    AgreementRecordImmutableError,
    AgreementTemplateBindingImmutableError,
    AgreementStatusTransitionError,
    AgreementTriggerError,
    InvalidPayloadError,
    ValidationError,
    ServiceError,
} from './errors';
import { isUniqueViolation } from '../db/errors';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { Template as CiceroTemplate } from '@accordproject/cicero-core';
import { templateFromDatabase, extractTemplateForDatabase } from '../handlers/templatebuilder';
import { concertoValidation } from '../handlers/concertovalidation';
import { HttpTemplateRetriever } from '../handlers/retrievers/HttpTemplateRetriever';
import type { ValidationResult } from '../handlers/crud';
import { authorize, type PolicyContext } from './policy';

// Slice 2 ported the CRUD lookup half. Slice 2b + 2c add the runtime half —
// convertAgreement + triggerAgreement — which wrap the real
// @accordproject/template-engine `TemplateArchiveProcessor`. The REST route
// used to inline this logic; now both REST and MCP call the same functions.
//
// templatebuilder + concertovalidation are technically under `handlers/` in
// the current tree but they are transport-agnostic utilities (no Express or
// MCP SDK imports), so importing them from a service does not violate the
// "services stay transport-agnostic" invariant. Moving them under a proper
// utility directory is a follow-up refactor.

type AgreementRow = typeof Agreement.$inferSelect;

// Once signing has finished (COMPLETED) or the agreement has been
// superseded (SUPERSEDED), the agreement's record is frozen: deal terms
// (`data`), the evidence of who signed (`signatures`, `agreementParties`),
// and everything else that documents the deal (`attachments`,
// `historyEntries`, `references`, `metadata`, `template`, `uri`, ...) must
// stop changing. Mistakes are fixed by voiding and reinstantiating the
// agreement, not by editing it in place.
const FULLY_FROZEN_STATUSES: ReadonlySet<string> = new Set(['COMPLETED', 'SUPERSEDED']);

// The only fields exempt from the freeze above: `agreementStatus` itself
// still needs to move (e.g. COMPLETED -> SUPERSEDED when a later agreement
// supersedes this one), and `state` is the trigger-driven runtime state
// column — triggerAgreement (above) only ever writes that one column, so
// post-completion trigger activity keeps working.
const MUTABLE_FIELDS_ONCE_FULLY_FROZEN: ReadonlySet<string> = new Set(['agreementStatus', 'state']);

// Deal terms lock earlier than the rest of the record: as soon as any
// signatory has started signing (SIGNING), the terms they're signing
// against must not move out from under them, even though the record as a
// whole (more signatures arriving, parties, etc.) is still legitimately
// changing. `data` therefore freezes from SIGNING onward, one status ahead
// of every other field.
const DATA_FROZEN_STATUS: string = 'SIGNING';

// Every freeze above hinges on `agreementStatus` never moving backward --
// otherwise a client unlocks a frozen record in two requests: PUT
// { agreementStatus: 'DRAFT' } on a COMPLETED row (allowed on its own,
// since agreementStatus is the one field the full-record freeze leaves
// mutable), then the record is DRAFT and everything, including `data`, is
// open again. `concertoValidation` only checks shape, not the state
// machine, so this has to be enforced here. Ranks encode the one-way
// lifecycle DRAFT -> SIGNING -> COMPLETED -> SUPERSEDED; a transition may
// jump forward (e.g. DRAFT straight to COMPLETED, for a single-signatory
// agreement) but never move to a lower rank.
const STATUS_RANK: Readonly<Record<string, number>> = {
    DRAFT: 0,
    SIGNING: 1,
    COMPLETED: 2,
    SUPERSEDED: 3,
};

/**
 * Deep-equality check used only to tell "no-op resend of the same value"
 * apart from an actual attempted change, independent of key order.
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
 * Guard for the generic CRUD PUT route (see `crud.ts`'s `guardUpdate` hook).
 *
 * - Any `agreementStatus` change must move to an equal-or-higher rank
 *   (DRAFT < SIGNING < COMPLETED < SUPERSEDED) -- never a downgrade. Checked
 *   first and unconditionally, since this is what stops the freezes below
 *   from being reversible.
 * - Once COMPLETED or SUPERSEDED, rejects a request that would change any
 *   recorded field — only `agreementStatus` and `state` may still be
 *   updated.
 * - While SIGNING, rejects a request that would change `data` alone; every
 *   other field (signatures arriving, parties, etc.) stays mutable, since
 *   that's the whole point of the SIGNING status.
 * - An agreement with a cached template (`templateHash` set) cannot change its
 *   decoded template identifier through PUT in any lifecycle status, including
 *   DRAFT.
 *
 * A field is only rejected if the request would actually change its value;
 * resending the current value (e.g. the same `data` with different key
 * order) is a no-op, not a violation.
 */
export function assertAgreementRecordMutable(existing: AgreementRow, updates: Record<string, unknown>): void {
    const status = existing.agreementStatus;

    if (
        Object.prototype.hasOwnProperty.call(updates, 'agreementStatus') &&
        updates.agreementStatus !== status
    ) {
        const nextStatus = updates.agreementStatus as string;
        const fromRank = STATUS_RANK[status];
        const toRank = STATUS_RANK[nextStatus];
        if (fromRank === undefined || toRank === undefined || toRank < fromRank) {
            throw new AgreementStatusTransitionError(existing.id, status, nextStatus);
        }
    }

    if (FULLY_FROZEN_STATUSES.has(status)) {
        for (const key of Object.keys(updates)) {
            if (MUTABLE_FIELDS_ONCE_FULLY_FROZEN.has(key)) continue;
            // With the current Agreement concept and default Concerto serialization,
            // these are virtual properties, not columns. Revisit this explicit list
            // if the model or serializer options change; do not skip arbitrary '$' keys.
            if (key === '$class' || key === '$identifier') continue;
            if (deepEqual((existing as Record<string, unknown>)[key], updates[key])) continue;
            // POST stores encodeURIComponent identifiers; PUT serializes them with
            // Concerto's encodeURI spelling. Compare the referenced URI, not its wrapper.
            if (key === 'template' && typeof existing.template === 'string' &&
                typeof updates.template === 'string' &&
                templateUriFromReference(existing.template) === templateUriFromReference(updates.template)) continue;

            throw new AgreementRecordImmutableError(existing.id, status, key);
        }
        return;
    }

    if (
        status === DATA_FROZEN_STATUS &&
        Object.prototype.hasOwnProperty.call(updates, 'data') &&
        !deepEqual(existing.data, updates.data)
    ) {
        throw new AgreementRecordImmutableError(existing.id, status, 'data');
    }

    // Runtime resolves cached agreements by hash. PUT cannot rebind that hash.
    if (
        existing.templateHash != null &&
        updates.template !== undefined &&
        templateUriFromReference(existing.template) !== templateUriFromReference(updates.template as string | null)
    ) {
        throw new AgreementTemplateBindingImmutableError(existing.id);
    }
}

/**
 * Replaces: makeApiRequest(`${API_BASE_URL}/agreements`)
 *
 * Bounded on the primitive so callers cannot regress into unbounded reads.
 * Defaults match the ≤100 cap the existing REST `parseQueryParams` already
 * applies, so the `apap://agreements` MCP resource path stays token-budget-
 * safe under the `ttlMs` / `cacheScope` hints from #201. Slice 3 REST
 * unification will pass `limit` / `offset` through from `parseQueryParams`.
 */
export async function listAgreements(
    context: PolicyContext,
    opts: { limit?: number; offset?: number } = {},
): Promise<AgreementRow[]> {
    await authorize(context, 'agreements:list', { type: 'agreement-collection' });
    const { db } = context;
    const limit = Math.min(100, Math.max(1, opts.limit ?? 100));
    const offset = Math.max(0, opts.offset ?? 0);
    // Stable pagination: without an explicit order, Postgres is free to return
    // rows in any order between the (limit=50, offset=0) and (limit=50,
    // offset=50) requests the paged `apap://agreements{?limit,offset}` MCP
    // resource issues, which can duplicate or skip rows. Mirrors the
    // asc(Agreement.id) default #225 landed for `listAgreementsPaged` so REST
    // and MCP page over the same stable order.
    return db.select().from(Agreement).orderBy(asc(Agreement.id)).limit(limit).offset(offset);
}

/** Lists rows for resource discovery, with room for one lookahead row. */
export async function listAgreementsForDiscovery(
    context: PolicyContext,
    limit: number,
    afterId: number | undefined,
): Promise<AgreementRow[]> {
    await authorize(context, 'agreements:list', { type: 'agreement-collection' });
    return context.db.select().from(Agreement)
        .where(afterId === undefined ? undefined : gt(Agreement.id, afterId))
        .orderBy(asc(Agreement.id))
        .limit(Math.min(101, limit));
}

/** Replaces: makeApiRequest(`${API_BASE_URL}/agreements/${id}`) */
export async function getAgreementById(context: PolicyContext, id: number): Promise<AgreementRow> {
    await authorize(context, 'agreements:read', { type: 'agreement', id });
    const { db } = context;
    const rows = await db.select().from(Agreement).where(eq(Agreement.id, id)).limit(1);
    if (rows.length === 0) throw new AgreementNotFoundError(String(id));
    return rows[0];
}

/**
 * Lookup by URI. Mirrors the getTemplateByUri surface from slice 1 so callers
 * that hold a resource URI (e.g. `apap://agreements/{id}` clients or a future
 * REST resource-URI route) do not have to reconstruct the numeric id first.
 */
export async function getAgreementByUri(context: PolicyContext, uri: string): Promise<AgreementRow> {
    await authorize(context, 'agreements:read', { type: 'agreement', id: uri });
    const { db } = context;
    const rows = await db.select().from(Agreement).where(eq(Agreement.uri, uri)).limit(1);
    if (rows.length === 0) throw new AgreementNotFoundError(uri);
    return rows[0];
}

/**
 * Resolves an agreement's `template` field to the template URI it names. The
 * field is either a plain URI or a Concerto relationship,
 * `resource:{ns}.Template#{identifier}`, whose identifier may be
 * percent-encoded: Concerto accepts both `#demo://x` and `#demo%3A%2F%2Fx`.
 * Looking up the encoded form verbatim finds no template.
 * POST stores normalized identifiers with encodeURIComponent; PUT stores Concerto's
 * encodeURI spelling. For these writer forms, decoding the relationship layer once
 * preserves the URI's own percent escapes. The frozen-record and template-use guards
 * must cover both forms, including existing rows if a future writer chooses a single spelling.
 */
export function templateUriFromReference<T extends string | null | undefined>(reference: T): T | string {
    if (!reference || !reference.startsWith('resource:')) return reference;
    const identifier = reference.split('#').slice(1).join('#');
    try {
        return decodeURIComponent(identifier);
    } catch {
        // A literal '%' that is not an escape: the identifier was never encoded.
        return identifier;
    }
}

// Agreement.template is a Concerto relationship, so the value that is stored
// has to be `resource:{type}#{identifier}`. Callers also send the bare
// identifiers this server documents and emits: an `http(s)://…cta` URL
// (POST /agreements fetches it) and the `ap://name@version#hash` URI
// POST /templates/archive assigns. Those are rewritten to the relationship
// before validation and before the row is written. `templateUriFromReference`
// turns that stored value back into the bare identifier for lookup and for
// HttpTemplateRetriever. An identifier that is already a `resource:` URI is
// returned unchanged — re-encoding it would split callers that stored an
// unencoded fragment from the bytes they sent.
const TEMPLATE_RELATIONSHIP_PREFIX = 'resource:org.accordproject.protocol@1.0.0.Template#';
const BARE_TEMPLATE_SCHEME = /^(?:https?|ap):\/\//;

export function normalizeAgreementTemplateReference(reference: string): string {
    if (reference.startsWith('resource:')) return reference;
    if (!BARE_TEMPLATE_SCHEME.test(reference)) return reference;
    return `${TEMPLATE_RELATIONSHIP_PREFIX}${encodeURIComponent(reference)}`;
}

/**
 * Validates an Agreement create/update body.
 * Intentionally mutates the caller's body: POST inserts that object and relies on
 * both template normalization and concertoValidation's data/state stringification.
 * Cloning here requires changing POST to persist the returned data as well.
 *
 * A bare `http(s)` or `ap://` template is rewritten to a `resource:` relationship
 * on `body` first, so Concerto accepts it. The returned `data` is
 * `serializer.toJSON` — the same object PUT persists via `req.body = customResult.data`.
 * Returning the raw body instead drops `$class` / `$identifier`, date normalization,
 * and Concerto's relationship spelling. POST still inserts `req.body` (template
 * already normalized; `data` / `state` stringified in place by concertoValidation).
 */
export async function validateAgreementBody(body: any): Promise<ValidationResult> {
    if (body && typeof body === 'object' && !Array.isArray(body) && typeof body.template === 'string') {
        body.template = normalizeAgreementTemplateReference(body.template);
    }
    return concertoValidation('Agreement', body);
}

export interface CreateAgreementOptions {
    organizationId?: number;
}

/**
 * Creates a new agreement row.
 *
 * Enforces:
 * 1. Policy authorization for 'agreements:create'
 * 2. Zod schema validation (AgreementInsertSchema)
 * 3. Concerto model validation (validateAgreementBody)
 * 4. Resolves and caches template via matching retriever if applicable
 * 5. Inserts agreement into DB and returns the created row
 */
export async function createAgreement(
    context: PolicyContext,
    rawBody: any,
    options?: CreateAgreementOptions,
): Promise<AgreementRow> {
    await authorize(context, 'agreements:create', { type: 'agreement-collection' });
    const { db } = context;

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new InvalidPayloadError('Agreement payload must be an object');
    }

    const zodValidation = (AgreementInsertSchema as any).safeParse(rawBody);
    if (!zodValidation.success) {
        throw new InvalidPayloadError('Schema validation failed', {
            issues: zodValidation.error.issues,
        });
    }

    const { success, error } = await validateAgreementBody(rawBody);
    if (!success) {
        throw new ValidationError('Invalid request body', {
            errors: error?.errors ?? [],
        });
    }

    const templateUri = templateUriFromReference(rawBody.template);
    let currentHash: string | null = null;

    const availableRetrievers = [
        new HttpTemplateRetriever()
    ];

    if (templateUri) {
        const matchingRetriever = availableRetrievers.find(r =>
            r.getURISchemes().some(scheme => templateUri.startsWith(`${scheme}:`))
        );

        if (matchingRetriever) {
            const buffer = await matchingRetriever.fetch(templateUri);
            const apTemplate = await CiceroTemplate.fromArchive(buffer);
            currentHash = apTemplate.getHash();

            const existing = await db
                .select()
                .from(Template)
                .where(or(eq(Template.hash, currentHash), eq(Template.uri, templateUri)))
                .limit(1);

            if (existing.length === 0) {
                const newDbTemplateRow = extractTemplateForDatabase(apTemplate, templateUri, currentHash);
                try {
                    await db.insert(Template)
                        .values(newDbTemplateRow)
                        .onConflictDoNothing({ target: Template.hash });
                } catch (err: unknown) {
                    if (isUniqueViolation(err)) {
                        const conflictRows = await db
                            .select()
                            .from(Template)
                            .where(or(eq(Template.hash, currentHash), eq(Template.uri, templateUri)))
                            .limit(1);
                        if (conflictRows.length > 0 && conflictRows[0].hash) {
                            currentHash = conflictRows[0].hash;
                        }
                    } else {
                        throw err;
                    }
                }
            } else if (existing[0].hash) {
                currentHash = existing[0].hash;
            }
        }
    }

    const insertData = {
        ...rawBody,
        templateHash: currentHash,
        organization: options?.organizationId !== undefined ? options.organizationId : rawBody.organization,
    };

    try {
        const inserted = await db.insert(Agreement).values(insertData).returning();
        return inserted[0];
    } catch (err: unknown) {
        if (!(err instanceof ServiceError) && isUniqueViolation(err)) {
            throw new AgreementDuplicateError(String(rawBody.uri ?? rawBody.id));
        }
        throw err;
    }
}

// Private helper. Both convertAgreement and triggerAgreement need the same
// (agreement, template, apTemplate) triple. Mirrors the resolveAgreement
// helper that used to live in handlers/agreements.ts.
//
// Template-resolution failures are surfaced as plain Errors (not typed
// ServiceErrors) so globalErrorHandler renders them as a plain 500 body
// `{ error: message }`. Preserves the wire shape existing REST clients
// depend on, inherited from the inline resolveAgreement helper. Applies to
// both convert and trigger REST routes so the two paths stay consistent.
async function resolveAgreementRuntime(context: PolicyContext, agreementId: number) {
    const { db } = context;
    const agreementRows = await db
        .select()
        .from(Agreement)
        .where(eq(Agreement.id, agreementId))
        .limit(1);
    if (agreementRows.length === 0) {
        throw new AgreementNotFoundError(String(agreementId));
    }
    const agreement = agreementRows[0];

    // Template-resolution failures are surfaced as plain Errors (not typed
    // ServiceErrors) so globalErrorHandler renders them as a plain 500 body
    // `{ error: message }`. Preserves the wire shape existing clients depend
    // on, which was inherited from the inline `resolveAgreement` helper in
    // handlers/agreements.ts before slice 2b/2c.
    let templateRow;
    if (agreement.templateHash) {
        const cached = await db
            .select()
            .from(Template)
            .where(eq(Template.hash, agreement.templateHash))
            .limit(1);
        if (cached.length === 0) {
            throw new Error(`Cached template missing from database.`);
        }
        templateRow = cached[0];
    } else {
        const templateUri = templateUriFromReference(agreement.template);
        const found = await db
            .select()
            .from(Template)
            .where(eq(Template.uri, templateUri))
            .limit(1);
        if (found.length === 0) {
            throw new Error(`Template with uri ${templateUri} referenced by agreement ${agreementId} does not exist`);
        }
        templateRow = found[0];
    }

    const apTemplate = await templateFromDatabase(templateRow);
    return { agreement, template: templateRow, apTemplate };
}

/** Replaces: makeApiRequest(`${API_BASE_URL}/agreements/${id}/convert/${format}`) */
export async function convertAgreement(
    context: PolicyContext,
    agreementId: number,
    format: string,
): Promise<string> {
    await authorize(context, 'agreements:convert', { type: 'agreement', id: agreementId });
    const { agreement, apTemplate } = await resolveAgreementRuntime(context, agreementId);
    const processor = new TemplateArchiveProcessor(apTemplate);
    try {
        return await processor.draft(agreement.data, format, {});
    } catch (err) {
        const reason = err instanceof Error ? err.message : ((err as any)?.message || String(err));
        throw new AgreementConversionError(agreementId, format, reason);
    }
}

/** Replaces: makeApiRequest(`${API_BASE_URL}/agreements/${id}/trigger`, POST) */
export async function triggerAgreement(
    context: PolicyContext,
    agreementId: number,
    requestBody: any,
): Promise<any> {
    await authorize(context, 'agreements:trigger', { type: 'agreement', id: agreementId });
    const { db } = context;
    const { agreement, apTemplate } = await resolveAgreementRuntime(context, agreementId);
    const processor = new TemplateArchiveProcessor(apTemplate);

    if (!requestBody || typeof requestBody !== 'object' || !requestBody.$class) {
        throw new InvalidPayloadError('Request payload must include a $class discriminator', {
            agreementId,
        });
    }

    const requestTypes = apTemplate.getRequestTypes();
    const matched = requestTypes.find((rt: any) => rt === requestBody.$class);
    if (!matched) {
        throw new InvalidPayloadError(
            `Invalid request type: ${requestBody.$class}. Expected one of: ${requestTypes.join(', ')}`,
            { agreementId, expectedTypes: requestTypes },
        );
    }

    const { success, error } = await concertoValidation(
        requestBody.$class,
        requestBody,
        apTemplate.getModelManager(),
    );
    if (!success) {
        throw new ValidationError('Trigger request validation failed', {
            agreementId,
            errors: error?.errors ?? [],
        });
    }

    // Wrap init + trigger + state-write in a transaction with a row-level lock.
    // SELECT FOR UPDATE blocks a concurrent trigger from reading the agreement's
    // state until this transaction commits, so two racing first-triggers can no
    // longer both see state == null and both call processor.init().
    //
    // Template resolution stays outside the transaction because templates are
    // immutable once created — no row-level serialisation needed there.
    //
    // TODO (existing, not slice 2b): allow state to be passed in as a parameter.
    return db.transaction(async (tx: any) => {
        const lockedRows = await tx
            .select()
            .from(Agreement)
            .where(eq(Agreement.id, agreementId))
            .for('update')
            .limit(1);
        if (lockedRows.length === 0) {
            throw new AgreementNotFoundError(String(agreementId));
        }
        const lockedAgreement = lockedRows[0];

        let triggerResult;
        try {
            let currentState = lockedAgreement.state;
            if (currentState == null) {
                const initResult = await processor.init(lockedAgreement.data);
                currentState = initResult.state;
            }
            triggerResult = await processor.trigger(lockedAgreement.data, requestBody, currentState);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            throw new AgreementTriggerError(String(agreementId), reason);
        }

        await tx
            .update(Agreement)
            .set({ state: triggerResult.state })
            .where(eq(Agreement.id, agreementId));

        return triggerResult;
    });
}

/**
 * Paginated variant of `listAgreements` for slice-3 REST unification.
 * Symmetric with `listTemplatesPaged`; see that function's doc for
 * read-skew and pagination-determinism notes.
 */
export async function listAgreementsPaged(
    context: PolicyContext,
    opts: {
        whereClause?: SQL;
        orderClause?: SQLWrapper | null;
        limit: number;
        offset: number;
    },
): Promise<{ items: AgreementRow[]; total: number }> {
    await authorize(context, 'agreements:list', { type: 'agreement-collection' });
    const { db } = context;
    const limit = Math.min(100, Math.max(1, opts.limit));
    const offset = Math.max(0, opts.offset);

    const [{ count: totalRow }] = await db
        .select({ count: count() })
        .from(Agreement)
        .where(opts.whereClause);

    const orderClause: SQLWrapper = opts.orderClause ?? asc(Agreement.id);
    const items = await db
        .select()
        .from(Agreement)
        .where(opts.whereClause)
        .orderBy(orderClause as SQL<unknown>)
        .limit(limit)
        .offset(offset);

    return { items, total: totalRow };
}
