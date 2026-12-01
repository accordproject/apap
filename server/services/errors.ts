/**
 * Typed error hierarchy for the service and handler layers.
 *
 * Handlers in this repo currently throw bare `Error` strings everywhere
 * (e.g. `throw new Error('Failed to load template')`). That gives callers
 * no way to distinguish a 404 from a 500, and gives clients nothing
 * actionable in the response body.
 *
 * Each error here carries a machine-readable code, an HTTP status, a
 * human message, and optional structured details. Route catch blocks
 * map `ServiceError` into the right HTTP response shape; anything that
 * is NOT a `ServiceError` is a genuine bug and gets treated as a 500.
 */

export class ServiceError extends Error {
    public readonly code: string;
    public readonly statusCode: number;
    public readonly details?: Record<string, unknown>;

    constructor(
        code: string,
        statusCode: number,
        message: string,
        details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'ServiceError';
        this.code = code;
        this.statusCode = statusCode;
        this.details = details;

        // Preserve prototype chain so `instanceof` works after transpilation.
        Object.setPrototypeOf(this, new.target.prototype);
    }

    /** Serialize for HTTP response bodies. Stack trace stays in server logs. */
    toJSON() {
        return {
            error: {
                code: this.code,
                message: this.message,
                ...(this.details && { details: this.details }),
            },
        };
    }
}

/** Raised when server configuration is invalid, not client input. */
export class InvalidConfigurationError extends ServiceError {
    constructor(message: string) {
        super('INVALID_CONFIGURATION', 500, message);
        this.name = 'InvalidConfigurationError';
    }
}

/** A duplicate reported by a CRUD router configured with a server-owned resource type. */
export class DuplicateResourceError extends ServiceError implements ClientSafeError {
    public readonly clientSafe = true as const;
    public readonly cause: unknown;

    constructor(resourceType: string, cause?: unknown) {
        super('DUPLICATE_RESOURCE', 409,
            `A resource with this unique identifier already exists for ${resourceType}.`,
            { resourceType });
        this.name = 'DuplicateResourceError';
        // Database errors may contain SQL and parameters; retain them without serializing them.
        Object.defineProperty(this, 'cause', { value: cause, enumerable: false });
    }
}

// -- Template errors --

export class TemplateNotFoundError extends ServiceError {
    constructor(identifier: string | number) {
        super('TEMPLATE_NOT_FOUND', 404, `Template not found: ${identifier}`, {
            identifier,
        });
        this.name = 'TemplateNotFoundError';
    }
}

export class SharedModelNotFoundError extends ServiceError {
    constructor(identifier: string | number) {
        super('SHARED_MODEL_NOT_FOUND', 404, `SharedModel not found: ${identifier}`, {
            identifier,
        });
        this.name = 'SharedModelNotFoundError';
    }
}

/**
 * Raised by PUT /sharedmodels/:id. Templates may link to a SharedModel via
 * `templateModel.sharedModel` instead of embedding `model.ctoFiles` inline, so
 * mutating a SharedModel in place would retroactively change the Concerto model
 * backing immutable Templates and frozen/atrHash-pinned Agreements. Create a
 * new SharedModel for a new version instead.
 */
export class SharedModelImmutableError extends ServiceError {
    constructor(identifier: string | number) {
        super(
            'SHARED_MODEL_IMMUTABLE',
            409,
            `SharedModel ${identifier} is immutable: content cannot be changed after creation. Create a new shared model for a new version.`,
            { identifier },
        );
        this.name = 'SharedModelImmutableError';
    }
}

/**
 * Raised by DELETE /sharedmodels/:id when at least one Template still
 * references this SharedModel via `templateModel.sharedModel`. Deleting it
 * would orphan those templates and break agreement convert/trigger/LCP calls.
 */
export class SharedModelInUseError extends ServiceError {
    constructor(identifier: string | number) {
        super(
            'SHARED_MODEL_IN_USE',
            409,
            `SharedModel ${identifier} cannot be deleted: still referenced by at least one template`,
            { identifier },
        );
        this.name = 'SharedModelInUseError';
    }
}

export class TemplateDuplicateError extends ServiceError {
    constructor(uri: string) {
        super('TEMPLATE_DUPLICATE', 409, `Template with URI already exists: ${uri}`, {
            uri,
        });
        this.name = 'TemplateDuplicateError';
    }
}

/**
 * Raised by PUT /templates/:id. A template's `hash` (for auto-cached
 * templates) or its role as a fixed, citable artifact (for directly-posted
 * ones) both depend on its content never changing after creation — there is
 * no first-class notion of "template versioning" elsewhere in this codebase
 * (see assertTemplateContentImmutable), so a new version must be a new row,
 * never an edit in place.
 */
export class TemplateImmutableError extends ServiceError {
    constructor(identifier: string | number) {
        super(
            'TEMPLATE_IMMUTABLE',
            409,
            `Template ${identifier} is immutable: content cannot be changed after creation. Create a new template for a new version.`,
            { identifier },
        );
        this.name = 'TemplateImmutableError';
    }
}

/**
 * Raised by DELETE /templates/:id when at least one Agreement still resolves
 * against this template (by cached `templateHash` or by `uri`). Deleting it
 * would orphan those agreements' template lookups.
 */
export class TemplateInUseError extends ServiceError {
    constructor(identifier: string | number) {
        super(
            'TEMPLATE_IN_USE',
            409,
            `Template ${identifier} cannot be deleted: still referenced by at least one agreement`,
            { identifier },
        );
        this.name = 'TemplateInUseError';
    }
}

/**
 * Raised when an uploaded `.cta` archive declares a Cicero compatibility
 * range (`package.json.accordproject.cicero`) that the server's own pinned
 * `@accordproject/cicero-core` version does not satisfy, or declares none
 * at all. The archive parsed fine — it's just not safe to execute against
 * this server's runtime.
 */
export class TemplateCiceroVersionMismatchError extends ServiceError {
    constructor(declaredRange: string | undefined, serverVersion: string, reason?: string) {
        super(
            'TEMPLATE_CICERO_VERSION_MISMATCH',
            422,
            declaredRange
                ? `Template requires Cicero ${declaredRange}, server supports ${serverVersion}`
                : `Template does not declare a supported Cicero version range; server supports ${serverVersion}`,
            { declaredRange, serverVersion, ...(reason && { reason }) },
        );
        this.name = 'TemplateCiceroVersionMismatchError';
    }
}

// -- Agreement errors --

export class AgreementNotFoundError extends ServiceError {
    constructor(identifier: string | number) {
        super('AGREEMENT_NOT_FOUND', 404, `Agreement not found: ${identifier}`, {
            identifier,
        });
        this.name = 'AgreementNotFoundError';
    }
}

/**
 * Raised when a PUT/PATCH attempts to change a field of an agreement that
 * is no longer allowed to change given its `agreementStatus`:
 *
 * - COMPLETED or SUPERSEDED: the whole record (`data`, `signatures`,
 *   `agreementParties`, `attachments`, `historyEntries`, `references`,
 *   `metadata`, `template`, `uri`, ...) is frozen — only `agreementStatus`
 *   itself (e.g. COMPLETED -> SUPERSEDED) and `state` (via the trigger
 *   endpoint) may still change.
 * - SIGNING: only `data` (the deal terms) is frozen, so a signature given
 *   against those terms can't be invalidated by a later edit; every other
 *   field stays mutable while signatures continue to arrive.
 *
 * Mistakes are fixed by voiding and reinstantiating the agreement, not by
 * editing it in place.
 */
export class AgreementRecordImmutableError extends ServiceError {
    constructor(agreementId: string | number, status: string, field: string) {
        super(
            'AGREEMENT_RECORD_IMMUTABLE',
            409,
            `Agreement ${agreementId} is immutable once its status is ${status} (attempted to change "${field}")`,
            { agreementId, status, field },
        );
        this.name = 'AgreementRecordImmutableError';
    }
}

/**
 * Raised when a DELETE attempts to remove an agreement that
 * is in a fully frozen/finalized state or contains signature evidence.
 */
export class AgreementNotDeletableError extends ServiceError {
    constructor(agreementId: string | number, status: string, reason: 'status' | 'signatures' = 'status') {
        const message = reason === 'signatures'
            ? `Agreement ${agreementId} cannot be deleted because it contains signature evidence`
            : `Agreement ${agreementId} cannot be deleted because it is in a fully frozen/finalized state (${status})`;

        super(
            'AGREEMENT_NOT_DELETABLE',
            409,
            message,
            { agreementId, status, reason },
        );
        this.name = 'AgreementNotDeletableError';
    }
}

/**
 * Raised when a PUT attempts to move `agreementStatus` to a lower-ranked
 * status than it's currently at (rank: DRAFT < SIGNING < COMPLETED <
 * SUPERSEDED) -- e.g. COMPLETED back to DRAFT, or SUPERSEDED back to
 * COMPLETED. The agreement lifecycle only moves forward; a downgrade would
 * make the freezes AgreementRecordImmutableError enforces reversible in two
 * requests (revert the status, then edit the now-reopened record).
 */
export class AgreementStatusTransitionError extends ServiceError {
    constructor(agreementId: string | number, from: string, to: string) {
        super(
            'AGREEMENT_STATUS_TRANSITION_INVALID',
            409,
            `Agreement ${agreementId} cannot move agreementStatus from ${from} back to ${to}`,
            { agreementId, from, to },
        );
        this.name = 'AgreementStatusTransitionError';
    }
}

export class AgreementTemplateBindingImmutableError extends ServiceError {
    constructor(agreementId: number) {
        super(
            'AGREEMENT_TEMPLATE_BINDING_IMMUTABLE',
            409,
            `Agreement ${agreementId} cannot change its template while it is bound to a cached archive`,
            { agreementId, field: 'template' },
        );
        this.name = 'AgreementTemplateBindingImmutableError';
    }
}

/**
 * Raised when a trigger request targets an agreement whose lifecycle status
 * is terminal (`SUPERSEDED`) and can no longer be executed or have its state
 * mutated.
 */
export class AgreementNotTriggerableError extends ServiceError implements ClientSafeError {
    public readonly clientSafe = true as const;

    constructor(agreementId: string | number, status: string) {
        super(
            'AGREEMENT_NOT_TRIGGERABLE',
            409,
            `Agreement ${agreementId} cannot be triggered because its status is ${status}`,
            { agreementId, status },
        );
        this.name = 'AgreementNotTriggerableError';
    }
}

export class AgreementConversionError extends ServiceError {
    constructor(agreementId: string | number, format: string, reason?: string) {
        super(
            'AGREEMENT_CONVERSION_FAILED',
            500,
            `Failed to convert agreement ${agreementId} to ${format}${reason ? ': ' + reason : ''}`,
            { agreementId, format, reason },
        );
        this.name = 'AgreementConversionError';
    }
}

// -- Generic input + validation errors --

export class InvalidPayloadError extends ServiceError {
    constructor(message: string, details?: Record<string, unknown>) {
        super('INVALID_PAYLOAD', 400, message, details);
        this.name = 'InvalidPayloadError';
    }
}

/**
 * Raised when a resource identifier is not one this implementation can
 * route by. The protocol leaves identifiers as strings; the RI uses Postgres
 * `serial` IDs, so it accepts decimal integers from 1 to 2147483647 and also
 * the row's own URI (`apap://agreements/1`), which is what `openapi.json` and
 * the generated client send. Anything else is rejected with 400 rather than a
 * 404 that implies the resource might exist under a different lookup (#309).
 */
export class InvalidIdentifierError extends ServiceError implements ClientSafeError {
    public readonly clientSafe = true as const;

    constructor(resourceType: string, identifier: string) {
        super(
            'INVALID_IDENTIFIER',
            400,
            `Invalid ${resourceType} identifier: expected an integer from 1 to 2147483647`,
            { identifier },
        );
        this.name = 'InvalidIdentifierError';
    }
}

/**
 * Raised when a collection filter names a real column but its value is not a
 * string, e.g. `?uri[x]=a`, which Express's extended query parser reads as an
 * object (#300). Rejected before SQL construction; otherwise the filter builds
 * an equality with no operand and Postgres fails the query with a 500. Also
 * raised when a value cannot be an integer for an integer column, e.g.
 * `?id=abc` or `?id=2147483648` (#340).
 */
export class InvalidQueryParameterError extends ServiceError implements ClientSafeError {
    public readonly clientSafe = true as const;

    constructor(parameter: string, expected = 'a string') {
        super(
            'INVALID_QUERY_PARAMETER',
            400,
            `Invalid value for query parameter "${parameter}": expected ${expected}`,
            { parameter },
        );
        this.name = 'InvalidQueryParameterError';
    }
}

export class ValidationError extends ServiceError {
    constructor(message: string, details?: Record<string, unknown>) {
        super('VALIDATION_ERROR', 422, message, details);
        this.name = 'ValidationError';
    }
}

// -- SSRF allowlist + external resource retrieval errors --

/**
 * Raised when a caller-supplied URL fails SSRF allowlist validation
 * (e.g. non-HTTPS scheme, credentials in URL, custom port, or unapproved host).
 * Messages are static security explanations with no upstream/DB text.
 */
export class AllowlistError extends ServiceError implements ClientSafeError {
    public readonly clientSafe = true as const;

    constructor(message: string, details?: Record<string, unknown>) {
        super('ALLOWLIST_VIOLATION', 400, message, details);
        this.name = 'AllowlistError';
    }
}

/**
 * Raised when fetching an allowlisted external template or model fails
 * (upstream HTTP error, timeout, network error, or response exceeding the
 * configured size limit).
 */
export class ExternalResourceFetchError extends ServiceError {
    constructor(message: string, statusCode: number = 502, details?: Record<string, unknown>) {
        super('EXTERNAL_RESOURCE_FETCH_FAILED', statusCode, message, details);
        this.name = 'ExternalResourceFetchError';
    }
}

// -- Upstream / inter-service errors --

/**
 * Raised when an MCP handler (or any service) calls into an upstream HTTP
 * dependency that returns a non-2xx response. Carries the URL, status, and
 * raw body so route catch blocks can decide whether to surface this as a
 * 502 to the caller or branch on the upstream status. Discussed in #143.
 */
export class UpstreamApiError extends ServiceError {
    public readonly upstreamUrl: string;
    public readonly httpStatus: number;
    public readonly upstreamBody: string;

    constructor(upstreamUrl: string, httpStatus: number, upstreamBody: string) {
        super(
            'UPSTREAM_API_ERROR',
            502,
            `Upstream API call to ${upstreamUrl} failed with HTTP ${httpStatus}`,
            { upstreamUrl, httpStatus, upstreamBody },
        );
        this.name = 'UpstreamApiError';
        this.upstreamUrl = upstreamUrl;
        this.httpStatus = httpStatus;
        this.upstreamBody = upstreamBody;
    }
}

/**
 * Raised when an agreement trigger fails for any reason other than the
 * agreement not existing (which is already covered by `AgreementNotFoundError`).
 * The upstream error text usually contains the Concerto validation failure
 * or runtime error from the template logic. Discussed in #143.
 */
export class AgreementTriggerError extends ServiceError {
    public readonly agreementId: string;
    public readonly upstreamMessage: string;

    constructor(agreementId: string, upstreamMessage: string) {
        super(
            'AGREEMENT_TRIGGER_FAILED',
            502,
            `Failed to trigger agreement ${agreementId}: ${upstreamMessage}`,
            { agreementId, upstreamMessage },
        );
        this.name = 'AgreementTriggerError';
        this.agreementId = agreementId;
        this.upstreamMessage = upstreamMessage;
    }
}

/**
 * Marks a `ServiceError` whose `message` and `details` are authored for API
 * clients and carry no upstream, template-runtime, or database text. Only
 * these cross the A2A boundary verbatim; everything else is reduced to a
 * stable code by the executor's allowlisted serializer. Opting in is a
 * deliberate per-error-type decision, never the default.
 */
export interface ClientSafeError {
    readonly clientSafe: true;
}

export function isClientSafeError(error: unknown): error is ServiceError & ClientSafeError {
    return error instanceof ServiceError && (error as Partial<ClientSafeError>).clientSafe === true;
}
