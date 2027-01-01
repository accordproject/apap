import { eq, asc, gt, SQL, SQLWrapper, count } from 'drizzle-orm';
import { isDeepStrictEqual } from 'util';
import type { DatabaseTransaction, DbExecutor } from '../db/client';
import { Agreement, Template } from '../db/schema';
import {
    AgreementNotFoundError,
    AgreementNotTriggerableError,
    AgreementConversionError,
    AgreementRecordImmutableError,
    AgreementTemplateBindingImmutableError,
    AgreementNotDeletableError,
    AgreementStatusTransitionError,
    AgreementTriggerError,
    InvalidIdentifierError,
    InvalidPayloadError,
    ServiceError,
    TemplateNotFoundError,
    ValidationError,
} from './errors';
// Must stay above template-engine, which crashes on load on Node 25 without it.
import './localStorageGuard';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { resolveSharedModelDomainModel, templateFromDatabase } from '../handlers/templatebuilder';
import { concertoValidation } from '../handlers/concertovalidation';
import type { ValidationResult } from '../handlers/crud';
import { isUriIdentifier, parseIntegerId } from './identifiers';
import { authorize, type PolicyContext } from './policy';
import { prepareTriggerReceipt, recordTriggerReceipt, replayTriggerReceipt } from './triggerReceipts';
import {
    templateUriFromReference,
    normalizeAgreementTemplateReference,
    templateUriCandidates,
    templateNeedsSharedModel,
    matchAnyUri,
} from './templateUri';

export {
    templateUriFromReference,
    normalizeAgreementTemplateReference,
    templateUriCandidates,
};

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
// changing. `data` and the template binding therefore freeze from SIGNING
// onward, ahead of the remaining record fields.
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
    // Rows stored from untagged input have no nested `$class`; Concerto adds it on PUT.
    // Skip the incoming one only then. A stored `$class` is still compared.
    const bKeys = Object.keys(b as Record<string, unknown>).filter((key) => key !== '$class' || aKeys.includes(key));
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
 * - While SIGNING, rejects changes to `data` or the effective template
 *   binding; signatures and other signing-stage fields remain mutable.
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

    // Uncached agreements resolve their template by URI at rendering time.
    // A different binding would change terms even when `data` is unchanged.
    if (
        status === DATA_FROZEN_STATUS &&
        existing.templateHash == null &&
        updates.template !== undefined &&
        templateUriFromReference(existing.template) !== templateUriFromReference(updates.template as string | null)
    ) {
        throw new AgreementRecordImmutableError(existing.id, status, 'template');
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
 * Guard for the generic CRUD DELETE route (see `crud.ts`'s `guardDelete` hook).
 *
 * - Once COMPLETED or SUPERSEDED, an agreement cannot be deleted. It is a
 *   frozen legal record and must be retained.
 */
export function assertAgreementRecordDeletable(existing: AgreementRow): void {
    const status = existing.agreementStatus;
    if (FULLY_FROZEN_STATUSES.has(status)) {
        throw new AgreementNotDeletableError(existing.id, status);
    }
    if (Array.isArray(existing.signatures) && existing.signatures.length > 0) {
        throw new AgreementNotDeletableError(existing.id, status, 'signatures');
    }
}

/**
 * Shared authorized, bounded, stably-ordered query used by both
 * `listAgreements` (`lookahead = 0`) and `listAgreementsWithHasMore` (`lookahead = 1`).
 */
async function queryAgreements(
    context: PolicyContext,
    opts: { limit?: number; offset?: number } = {},
    lookahead: 0 | 1 = 0,
): Promise<{ rows: AgreementRow[]; limit: number; offset: number }> {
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
    const rows = await db
        .select()
        .from(Agreement)
        .orderBy(asc(Agreement.id))
        .limit(limit + lookahead)
        .offset(offset);
    return { rows, limit, offset };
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
    return (await queryAgreements(context, opts, 0)).rows;
}

/**
 * Lists agreements with an exact `hasMore` signal using a `limit + 1` lookahead
 * query, avoiding false positives when the total row count is an exact multiple
 * of `limit`. Shares `queryAgreements` with `listAgreements` so authorization,
 * clamping, and ordering stay in one place. `nextOffset` uses the effective
 * page size and is present only when another page exists.
 */
export async function listAgreementsWithHasMore(
    context: PolicyContext,
    opts: { limit?: number; offset?: number } = {},
): Promise<{ items: AgreementRow[]; hasMore: boolean; nextOffset?: number }> {
    const { rows, limit, offset } = await queryAgreements(context, opts, 1);
    const hasMore = rows.length > limit;
    return {
        items: rows.slice(0, limit),
        hasMore,
        ...(hasMore ? { nextOffset: offset + limit } : {}),
    };
}

/** Lists rows for resource discovery, with room for one lookahead row. */
export async function listAgreementsForDiscovery(
    context: PolicyContext,
    limit: number,
    afterId: number | undefined,
): Promise<Pick<AgreementRow, 'id'>[]> {
    await authorize(context, 'agreements:list', { type: 'agreement-collection' });
    return context.db.select({ id: Agreement.id }).from(Agreement)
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
 * Resolves an agreement identifier (integer ID or resource URI) to its numeric row ID
 * without reading the full row or requiring `agreements:read` authorization.
 */
export async function resolveAgreementId(
    context: PolicyContext,
    rawId: string,
    action: 'agreements:convert' | 'agreements:trigger',
): Promise<number> {
    const id = parseIntegerId(rawId);
    if (id !== undefined) {
        return id;
    }
    if (!isUriIdentifier(rawId)) {
        throw new InvalidIdentifierError('Agreement', rawId);
    }
    // Authorize before revealing whether the URI exists. The operation also checks the resolved ID.
    await authorize(context, action, { type: 'agreement', id: rawId });
    const rows = await context.db
        .select({ id: Agreement.id })
        .from(Agreement)
        .where(eq(Agreement.uri, rawId))
        .limit(1);
    if (rows.length === 0) {
        throw new AgreementNotFoundError(rawId);
    }
    return rows[0].id;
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
// Agreement.template is a Concerto relationship, so the value that is stored
// has to be `resource:{type}#{identifier}`. Callers also send the bare
// identifiers this server documents and emits: an `http(s)://…cta` URL
// (POST /agreements fetches it) and the `ap://name@version#hash` URI
// POST /templates/archive assigns. Those are rewritten to the relationship
// before validation and before the row is written. `templateUriFromReference`
// turns that stored value back into the bare identifier for lookup and for
// HttpTemplateRetriever. An identifier that is already a `resource:` URI is
// returned unchanged — re-encoding it would split callers that stored an
// unencoded fragment from the bytes they sent. See `./templateUri.ts` for the
// shared URI normalization and candidate helpers.

// Same format Concerto requires for DateTime fields. It does not check `$timestamp` itself.
const QUALIFIED_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isQualifiedDateTime(value: unknown): boolean {
    return typeof value === 'string' && QUALIFIED_DATE_TIME.test(value) && !Number.isNaN(Date.parse(value));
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
    const result = await concertoValidation('Agreement', body);
    // Concerto stamps transactions with the current time and ignores the `$timestamp` sent.
    // A history entry must keep its own time, so put back exactly what the caller sent.
    for (const [index, entry] of (result.data?.historyEntries ?? []).entries()) {
        const { $timestamp } = body.historyEntries[index];
        if ($timestamp === undefined) {
            delete entry.$timestamp;
        } else if ($timestamp === null || isQualifiedDateTime($timestamp)) {
            entry.$timestamp = $timestamp;
        } else {
            const message = `Expected historyEntries[${index}].$timestamp to be a date-time with a time zone but found ${JSON.stringify($timestamp)}`;
            return { success: false, error: { errors: [{ message }] } };
        }
    }
    return result;
}

/** Resolve the database row before constructing an archive or loading its models. */
async function resolveTemplateRowForAgreement(db: DbExecutor, agreement: AgreementRow) {
    // Cached agreements resolve by templateHash, others by template URI.
    // Either lookup throws TemplateNotFoundError when no template matches.
    let templateRow;
    if (agreement.templateHash) {
        const cached = await db
            .select()
            .from(Template)
            .where(eq(Template.hash, agreement.templateHash))
            .limit(1);
        if (cached.length === 0) {
            throw new TemplateNotFoundError(agreement.templateHash);
        }
        templateRow = cached[0];
    } else {
        const templateUri = templateUriFromReference(agreement.template);
        const lookupUris = templateUriCandidates(agreement.template);
        const whereCondition = matchAnyUri(Template.uri, lookupUris);
        if (!whereCondition) {
            throw new TemplateNotFoundError(templateUri ?? '');
        }
        const found = await db
            .select()
            .from(Template)
            .where(whereCondition)
            .limit(lookupUris.length);
        if (found.length === 0) {
            throw new TemplateNotFoundError(templateUri);
        }
        templateRow = found.length === 1
            ? found[0]
            : lookupUris
                .map((uri) => found.find((row) => row.uri === uri))
                .find((row): row is NonNullable<typeof row> => row !== undefined) ?? found[0];
    }

    return templateRow;
}

async function resolveTemplateForAgreement(db: DbExecutor, agreement: AgreementRow) {
    const template = await resolveTemplateRowForAgreement(db, agreement);
    const apTemplate = templateNeedsSharedModel(template)
        ? await templateFromDatabase(template, db)
        : await templateFromDatabase(template);
    return { template, apTemplate };
}

async function readAgreementForRuntime(db: DbExecutor, agreementId: number) {
    const agreementRows = await db
        .select()
        .from(Agreement)
        .where(eq(Agreement.id, agreementId))
        .limit(1);
    if (agreementRows.length === 0) {
        throw new AgreementNotFoundError(String(agreementId));
    }
    return agreementRows[0];
}

async function resolveAgreementRuntime(context: PolicyContext, agreementId: number) {
    const { db } = context;
    const agreement = await readAgreementForRuntime(db, agreementId);
    const { template, apTemplate } = await resolveTemplateForAgreement(db, agreement);
    return { agreement, template, apTemplate };
}

/**
 * Drops request types that another accepted type extends, such as the runtime's
 * generic `Request`. Sending one runs the template logic with none of its inputs.
 */
function mostSpecificRequestTypes(apTemplate: any, requestTypes: string[]): string[] {
    if (requestTypes.length < 2) return requestTypes;
    const modelManager = apTemplate.getModelManager();
    const extended = new Set(requestTypes.flatMap((fqn) =>
        modelManager.getType(fqn).getAllSuperTypeDeclarations().map((d: any) => d.getFullyQualifiedName())));
    return requestTypes.filter((fqn) => !extended.has(fqn));
}

/** Fill omitted fields from Concerto without changing supplied values or adding runtime metadata. */
function applyRequestDefaults(input: unknown, normalized: unknown): unknown {
    if (Array.isArray(input) && Array.isArray(normalized)) {
        return input.map((item, index) => applyRequestDefaults(item, normalized[index]));
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        !normalized || typeof normalized !== 'object' || Array.isArray(normalized)) {
        return input;
    }

    const defaults = Object.entries(normalized).filter(([key]) =>
        !key.startsWith('$') && !Object.prototype.hasOwnProperty.call(input, key));
    const normalizedFields = normalized as Record<string, unknown>;
    const supplied = Object.entries(input).map(([key, value]) =>
        [key, applyRequestDefaults(value, normalizedFields[key])]);
    return Object.fromEntries([...defaults, ...supplied]);
}

async function validateTriggerRequest(apTemplate: any, agreementId: number, requestBody: any): Promise<unknown> {
    if (!requestBody || typeof requestBody !== 'object' || !requestBody.$class) {
        throw new InvalidPayloadError('Request payload must include a $class discriminator', {
            agreementId,
        });
    }

    const requestTypes: string[] = apTemplate.getRequestTypes();
    const expectedTypes = mostSpecificRequestTypes(apTemplate, requestTypes);
    if (!expectedTypes.includes(requestBody.$class)) {
        const reason = requestTypes.includes(requestBody.$class)
            ? `${requestBody.$class} is a base request type and carries none of the template's inputs`
            : `Invalid request type: ${requestBody.$class}`;
        throw new InvalidPayloadError(
            `${reason}. Expected one of: ${expectedTypes.join(', ')}`,
            { agreementId, expectedTypes },
        );
    }

    const { success, error, data } = await concertoValidation(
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
    return applyRequestDefaults(requestBody, data);
}

export const SUPPORTED_CONVERSION_FORMATS = ['html', 'markdown'] as const;
export type ConversionFormat = (typeof SUPPORTED_CONVERSION_FORMATS)[number];

/**
 * Deserializes a Concerto JSON scalar string (`Agreement.data` or `Agreement.state`)
 * into a plain object for `@accordproject/template-engine`. Pre-existing object values
 * pass through unchanged.
 */
function parseAgreementJsonObject(value: unknown, fieldName: 'data' | 'state'): unknown {
    if (typeof value !== 'string') {
        return value;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new Error(`Invalid JSON string for Agreement.${fieldName}`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`Agreement.${fieldName} must deserialize to a JSON object`);
    }
    return parsed;
}

/**
 * Validates that a conversion target format is supported by APAP ('html' or 'markdown').
 * Throws InvalidPayloadError (HTTP 400) before any DB lookup or template execution.
 */
export function assertSupportedConversionFormat(
    format: string,
): asserts format is ConversionFormat {
    if (!(SUPPORTED_CONVERSION_FORMATS as readonly string[]).includes(format)) {
        throw new InvalidPayloadError(
            `Unsupported conversion format: ${format}. Expected one of: ${SUPPORTED_CONVERSION_FORMATS.join(', ')}`,
            {
                format,
                supportedFormats: SUPPORTED_CONVERSION_FORMATS,
            },
        );
    }
}

/**
 * Replaces: makeApiRequest(`${API_BASE_URL}/agreements/${id}/convert/${format}`)
 *
 * `currentTime`, when supplied, is what the template engine binds to `now`
 * (see TemplateArchiveProcessor.draft). Callers that need reproducible bytes
 * — the LCP terms artifact — must pass it; omitting it preserves the existing
 * behaviour of rendering against the live clock, which is correct for a
 * one-off conversion but makes any template that renders `now` non-deterministic.
 */
export type AgreementDrafter = (format: string, currentTime?: string) => Promise<string>;

async function draftWithProcessor(
    processor: TemplateArchiveProcessor,
    agreement: AgreementRow,
    format: string,
    currentTime?: string,
): Promise<string> {
    assertSupportedConversionFormat(format);
    try {
        const agreementData = parseAgreementJsonObject(agreement.data, 'data');
        return await processor.draft(agreementData, format, {}, currentTime);
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new AgreementConversionError(agreement.id, format, reason);
    }
}

/**
 * Resolves and compiles an agreement's template once so callers that render
 * multiple variants (such as LCP reproducibility probes) can reuse one
 * `TemplateArchiveProcessor` across `draft` calls.
 */
export async function createAgreementDrafter(
    context: PolicyContext,
    agreement: AgreementRow,
): Promise<AgreementDrafter> {
    await authorize(context, 'agreements:convert', { type: 'agreement', id: agreement.id });
    const { apTemplate } = await resolveTemplateForAgreement(context.db, agreement);
    const processor = new TemplateArchiveProcessor(apTemplate);
    return (format: string, currentTime?: string) =>
        draftWithProcessor(processor, agreement, format, currentTime);
}

export async function convertAgreement(
    context: PolicyContext,
    agreementId: number,
    format: string,
    currentTime?: string,
): Promise<string> {
    await authorize(context, 'agreements:convert', { type: 'agreement', id: agreementId });
    assertSupportedConversionFormat(format);
    const { agreement, apTemplate } = await resolveAgreementRuntime(context, agreementId);
    return draftWithProcessor(new TemplateArchiveProcessor(apTemplate), agreement, format, currentTime);
}

/** Statuses where an agreement has been replaced and can no longer be triggered. */
const NON_TRIGGERABLE_STATUSES: ReadonlySet<string> = new Set(['SUPERSEDED']);

function assertAgreementTriggerable(agreementId: number, status: string | undefined): void {
    if (status && NON_TRIGGERABLE_STATUSES.has(status)) {
        throw new AgreementNotTriggerableError(agreementId, status);
    }
}

export interface TriggerAgreementOptions {
    /** Stable identity of one logical trigger, scoped to this agreement and authenticated principal. */
    readonly operationKey?: string;
}

async function lockAgreementForTrigger(tx: DatabaseTransaction, agreementId: number): Promise<AgreementRow> {
    const [agreement] = await tx
        .select()
        .from(Agreement)
        .where(eq(Agreement.id, agreementId))
        .for('update')
        .limit(1);
    if (!agreement) {
        throw new AgreementNotFoundError(String(agreementId));
    }
    return agreement;
}

async function executeLockedTrigger(
    tx: DatabaseTransaction,
    agreement: AgreementRow,
    apTemplate: Awaited<ReturnType<typeof templateFromDatabase>>,
    request: unknown,
) {
    const processor = new TemplateArchiveProcessor(apTemplate);
    let triggerResult;
    try {
        const agreementData = parseAgreementJsonObject(agreement.data, 'data');
        let currentState: unknown;
        // A stateless template needs neither initialization nor persisted state.
        if (apTemplate.isStateful()) {
            const storedState = agreement.state;
            currentState = storedState == null
                ? (await processor.init(agreementData)).state
                : parseAgreementJsonObject(storedState, 'state');
        }
        triggerResult = await processor.trigger(agreementData, request, currentState);
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new AgreementTriggerError(String(agreement.id), reason);
    }

    if (triggerResult.state !== undefined) {
        await tx
            .update(Agreement)
            .set({ state: triggerResult.state })
            .where(eq(Agreement.id, agreement.id));
    }
    return triggerResult;
}

/** Capture the selected database template and any shared model without loading the archive. */
async function readKeyedTriggerTemplate(db: DbExecutor, agreement: AgreementRow) {
    const template = await resolveTemplateRowForAgreement(db, agreement);
    if (!templateNeedsSharedModel(template)) {
        return template;
    }
    const { sharedModel, ...templateModel } = template.templateModel as { sharedModel: string };
    const model = await resolveSharedModelDomainModel(db, sharedModel);
    return { ...template, templateModel: { ...templateModel, model } };
}

const MAX_TEMPLATE_PREPARATION_ATTEMPTS = 3;

async function triggerKeyedAgreement(
    db: PolicyContext['db'],
    agreementId: number,
    { identity, snapshot }: ReturnType<typeof prepareTriggerReceipt>,
) {
    // Proposed supersession policy: a committed receipt remains recoverable
    // after new execution is blocked. triggerAgreement authorizes both paths.
    const replay = await replayTriggerReceipt(db, identity);
    if (replay !== undefined) {
        return replay;
    }

    let template: Awaited<ReturnType<typeof readKeyedTriggerTemplate>> | undefined;
    for (let attempt = 0; attempt < MAX_TEMPLATE_PREPARATION_ATTEMPTS; attempt++) {
        // The loader may retrieve external models. Prepare before opening a
        // transaction. Keep any error until the locked receipt recheck, since
        // another caller may have committed while preparation was in progress.
        const prepared = await (async () => {
            if (!template) {
                const agreement = await readAgreementForRuntime(db, agreementId);
                assertAgreementTriggerable(agreementId, agreement.agreementStatus);
                template = await readKeyedTriggerTemplate(db, agreement);
            }
            const apTemplate = await templateFromDatabase(template);
            const request = await validateTriggerRequest(apTemplate, agreementId, snapshot);
            return { apTemplate, request };
        })().catch((error: unknown) => ({ error }));

        // READ COMMITTED lets the second receipt read see the previous lock
        // holder's commit, including stateless triggers without a state write.
        const outcome = await db.transaction(async (tx) => {
            const agreement = await lockAgreementForTrigger(tx, agreementId);
            const committed = await replayTriggerReceipt(tx, identity);
            if (committed !== undefined) {
                return { result: committed };
            }

            assertAgreementTriggerable(agreementId, agreement.agreementStatus);
            const selectedTemplate = await readKeyedTriggerTemplate(tx, agreement);
            if (!isDeepStrictEqual(template, selectedTemplate)) {
                return { template: selectedTemplate };
            }
            if ('error' in prepared) {
                throw prepared.error;
            }
            const result = await executeLockedTrigger(tx, agreement, prepared.apTemplate, prepared.request);
            return { result: await recordTriggerReceipt(tx, identity, result) };
        }, { isolationLevel: 'read committed' });

        if ('result' in outcome) {
            return outcome.result;
        }
        // A rebind or a newly preferred URI/model requires new preparation,
        // with the previous transaction and its lock already released.
        template = outcome.template;
    }

    throw new ServiceError('TRIGGER_TEMPLATE_CHANGED', 409,
        'The agreement template changed during trigger preparation. Retry the operation.');
}

/** Replaces: makeApiRequest(`${API_BASE_URL}/agreements/${id}/trigger`, POST) */
export async function triggerAgreement(
    context: PolicyContext,
    agreementId: number,
    requestBody: any,
    options: TriggerAgreementOptions = {},
): Promise<any> {
    await authorize(context, 'agreements:trigger', { type: 'agreement', id: agreementId });
    const { db } = context;
    if (options.operationKey !== undefined) {
        return triggerKeyedAgreement(db, agreementId,
            prepareTriggerReceipt(context.principal, agreementId, options.operationKey, requestBody));
    }
    const initial = await resolveAgreementRuntime(context, agreementId);
    assertAgreementTriggerable(agreementId, initial.agreement.agreementStatus);
    const initialRequest = await validateTriggerRequest(initial.apTemplate, agreementId, requestBody);

    // Wrap init + trigger + state-write in a transaction with a row-level lock.
    // SELECT FOR UPDATE blocks a concurrent trigger from reading the agreement's
    // state until this transaction commits, so two racing first-triggers can no
    // longer both see state == null and both call processor.init().
    //
    // If a concurrent update changed the DRAFT agreement's template binding
    // before we acquired the lock, re-resolve and re-validate against the
    // locked row's template so we never execute stale logic against new data.
    return db.transaction(async (tx) => {
        const lockedAgreement = await lockAgreementForTrigger(tx, agreementId);
        assertAgreementTriggerable(agreementId, lockedAgreement.agreementStatus);
        let apTemplate = initial.apTemplate;
        let triggerRequest = initialRequest;

        // Hashes take precedence over URIs. For URI-bound agreements, different
        // stored spellings can select different exact matches before URI fallback.
        if (
            lockedAgreement.templateHash !== initial.agreement.templateHash ||
            (!lockedAgreement.templateHash && lockedAgreement.template !== initial.agreement.template)
        ) {
            ({ apTemplate } = await resolveTemplateForAgreement(tx, lockedAgreement));
            triggerRequest = await validateTriggerRequest(apTemplate, agreementId, requestBody);
        }

        return executeLockedTrigger(tx, lockedAgreement, apTemplate, triggerRequest);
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
