import express from 'express';
import { Agreement, AgreementInsertSchema } from '../db/schema';
import type { Database } from '../db/client';
import { buildCrudRouter, parseIntegerId, pathIdentifierCondition } from './crud';
import { extractTemplateForDatabase } from './templatebuilder';
import { eq } from 'drizzle-orm';
import { isUniqueViolation } from '../db/errors';
import { HttpTemplateRetriever } from './retrievers/HttpTemplateRetriever';
import {
    AgreementNotFoundError,
    AgreementTriggerError,
    DuplicateResourceError,
    InvalidIdentifierError,
    InvalidPayloadError,
    ServiceError,
    ValidationError,
} from '../services/errors';
import {
    assertAgreementRecordDeletable,
    assertSupportedConversionFormat,
    type ConversionFormat,
    guardAgreementUpdate,
    insertAgreement,
    convertAgreement,
    listAgreementsPaged,
    triggerAgreement,
    templateUriFromReference,
    validateAgreementBody,
} from '../services/agreementService';
import { uriStartsWithScheme } from '../services/templateUri';
import { buildAgreementLegalContext, getAgreementTerms, resolvePublicBaseUrl } from '../services/lcpService';
import { assertTemplateRowIsValid, loadValidatedTemplateArchive } from '../services/templateService';
import { asyncHandler } from '../middleware/errorHandler';
import { createLegacyPolicyContext } from '../services/policy';
import { agreementToConcerto } from './concertoSerialization';

const router = express.Router();

/**
 * @param req The Express request containing the agreement payload to create.
 * @param res The Express response used to return the created agreement or an error.
 * @return Resolves after the agreement creation response has been written.
 * @details Validates the incoming agreement body with Zod and Concerto, optionally
 * resolves and caches a remote template archive when the template URI matches a supported
 * retriever, and finally inserts the agreement into the database.
 */
router.post('/', asyncHandler(async (req, res) => {
        const db = res.locals.db;
        
        // ponytail: cast schema to any due to zod v3 -> v4 upgrade depth-instantiation
        // issue with drizzle-zod. Runtime unaffected.
        const zodValidation = (AgreementInsertSchema as any).safeParse(req.body);
        if (!zodValidation.success) {
            return res.status(400).json({ error: 'Schema validation failed', details: zodValidation.error.issues });
        }

        const { success, error } = await validateAgreementBody(req.body);
        if (!success) {
            return res.status(400).json({ error: 'Invalid request body', details: error.errors });
        }

        const templateUri = templateUriFromReference(req.body.template);

        let cachedTemplate: ReturnType<typeof extractTemplateForDatabase> | undefined;
        const availableRetrievers = [new HttpTemplateRetriever()];
        if (templateUri) {
            const matchingRetriever = availableRetrievers.find(r =>
                r.getURISchemes().some(scheme => uriStartsWithScheme(templateUri, scheme))
            );
            if (matchingRetriever) {
                const buffer = await matchingRetriever.fetch(templateUri);
                const apTemplate = await loadValidatedTemplateArchive(buffer);
                cachedTemplate = extractTemplateForDatabase(apTemplate, templateUri, apTemplate.getHash());
            }
        }

        // Keep POST's validated body and its relationship spelling.
        let inserted: Awaited<ReturnType<typeof insertAgreement>>;
        try {
            inserted = await insertAgreement(db, {
                ...req.body,
                organization: res.locals.orgId !== undefined ? res.locals.orgId : req.body.organization
            }, cachedTemplate, assertTemplateRowIsValid);
        } catch (err: unknown) {
            if (!(err instanceof ServiceError) && isUniqueViolation(err)) {
                throw new DuplicateResourceError('Agreement', err);
            }
            throw err;
        }
        res.json(agreementToConcerto(inserted));
}));

const crudRouter = buildCrudRouter({
    table: Agreement,
    typeName: 'Agreement',
    // ponytail: cast schema to any due to zod v3 -> v4 upgrade depth-instantiation
    // issue with drizzle-zod. Runtime unaffected.
    validateBody: { schema: AgreementInsertSchema as any, custom: (body) => validateAgreementBody(body) },
    guardUpdate: guardAgreementUpdate,
    guardDelete: (existing) => assertAgreementRecordDeletable(existing),
    listService: (context, opts) => listAgreementsPaged(context, opts),
    transformResponse: agreementToConcerto,
});

/**
 * Resolves the `:id` segment of the agreement sub-routes to the agreement's integer id.
 * Like the single-resource routes (#410), the segment is either the integer id or the
 * agreement's `uri`, which is how `openapi.json` and the generated client fill
 * `{agreementId}`. A URI is looked up on the `uri` column; one that matches no agreement
 * is a 404, the same as an unknown integer id. Anything else is a 400.
 */
async function resolveAgreementId(db: Database, rawId: string): Promise<number> {
    const id = parseIntegerId(rawId);
    if (id !== undefined) {
        return id;
    }
    const condition = pathIdentifierCondition(Agreement, rawId);
    if (!condition) {
        throw new InvalidIdentifierError('Agreement', rawId);
    }
    const rows = await db.select({ id: Agreement.id }).from(Agreement).where(condition).limit(1);
    if (rows.length === 0) {
        throw new AgreementNotFoundError(rawId);
    }
    return rows[0].id;
}

const CONVERSION_CONTENT_TYPES: Readonly<Record<ConversionFormat, string>> = {
    html: 'text/html',
    markdown: 'text/markdown',
};

/**
 * @param req The Express request containing the agreement id and output format.
 * @param res The Express response used to return the converted agreement draft.
 * @return Resolves after the converted agreement text or an error response has been written.
 * @details Resolves the agreement and its template, creates a `TemplateArchiveProcessor`,
 * and delegates the conversion to the template engine's draft support for the requested format.
 */
crudRouter.get('/:id/convert/:format', asyncHandler(async function (req, res) {
    const format = req.params.format;
    assertSupportedConversionFormat(format);
    const id = await resolveAgreementId(res.locals.db, req.params.id);
    const context = res.locals.policyContext ?? createLegacyPolicyContext(res.locals.db);
    const draftResult = await convertAgreement(context, id, format);
    res.setHeader('Content-Type', CONVERSION_CONTENT_TYPES[format]);
    res.send(draftResult);
}));

/**
 * @param req The Express request containing the agreement id and trigger payload.
 * @param res The Express response used to return the trigger result or validation errors.
 * @return Resolves after the trigger response has been written.
 * @details Validates the incoming trigger request against the template request types,
 * initializes agreement state when needed, executes the agreement logic through the
 * template archive processor, and persists the updated agreement state back to the database.
 */
crudRouter.post('/:id/trigger', asyncHandler(async function (req, res) {
    const id = await resolveAgreementId(res.locals.db, req.params.id);
    try {
        const context = res.locals.policyContext ?? createLegacyPolicyContext(res.locals.db);
        const triggerResult = await triggerAgreement(context, id, req.body);
        res.json(triggerResult);
    } catch (err: any) {
        // Preserve the legacy `{ isError: true }` at HTTP 200 for the error
        // families that used to be caught inline: payload validation (both
        // `$class` mismatch and Concerto errors) and execution failures. Not-
        // found + template-resolution errors bubble to globalErrorHandler.
        //
        // The specific `errorMessage`/`errorDetails` shape here matches what
        // the inline REST handler produced pre-slice-2c so existing clients
        // do not observe a wire change:
        // - InvalidPayloadError -> full message on both fields (was raw Error.message)
        // - ValidationError -> hardcoded top-line + first concerto error detail
        // - AgreementTriggerError -> upstream reason (unwrap the typed prefix)
        if (err instanceof InvalidPayloadError) {
            res.json({ isError: true, errorMessage: err.message, errorDetails: err.message });
            return;
        }
        if (err instanceof ValidationError) {
            const firstError = (err.details as any)?.errors?.[0]?.message ?? err.message;
            res.json({
                isError: true,
                errorMessage: 'Trigger request validation failed',
                errorDetails: firstError,
            });
            return;
        }
        if (err instanceof AgreementTriggerError) {
            console.error({
                type: 'operation_failed',
                operation: 'triggerAgreement',
                agreementId: req.params.id,
            });
            const upstream = (err as any).upstreamMessage ?? err.message;
            res.json({ isError: true, errorMessage: upstream, errorDetails: upstream });
            return;
        }
        throw err;
    }
}));

/**
 * @param req The Express request containing the agreement id.
 * @param res The Express response used to return the agreement's LCP terms artifact.
 * @return Resolves after the terms document or a not-found error has been written.
 * @details Serves the Legal Context Protocol terms document for an agreement
 * — a Markdown rendering via the same `convertAgreement` path as
 * `/:id/convert/:format`. The ETag is the SHA-256 digest of exactly the bytes
 * returned, so a client can verify what it fetched without re-hashing
 * separately.
 *
 * The bytes are reproducible across requests only when the template text does
 * not read the template engine's live clock (`now`). This endpoint still
 * renders live either way; it is `/legal-context` that withholds `atrHash` for
 * non-reproducible templates, so an agreement whose terms drift never makes
 * the LCP "byte-identical on every serve" claim.
 */
crudRouter.get('/:id/terms', asyncHandler(async function (req, res) {
    const id = await resolveAgreementId(res.locals.db, req.params.id);
    const terms = await getAgreementTerms(res.locals.db, id);
    res.setHeader('Content-Type', terms.contentType);
    res.setHeader('ETag', `"${terms.atrHash}"`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    // ETag is not a CORS-safelisted response header — without this, a
    // cross-origin client can read the body but not the digest, defeating
    // the hash/ETag verification this endpoint's docs promise.
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.send(terms.body);
}));

/**
 * @param req The Express request containing the agreement id.
 * @param res The Express response used to return the agreement's LCP legal-context document.
 * @return Resolves after the `LegalContext` JSON document or a not-found error has been written.
 * @details Serves the resource-scoped Legal Context Protocol (legalcontextprotocol.org
 * v1.0) discovery document for one agreement. This is the primary LCP surface for
 * APAP: a multi-tenant host cannot publish a single spec-compliant
 * `/.well-known/legal-context.json` per agreement (RFC 8615 scopes well-known URIs
 * to the origin), so per-agreement documents live at this ordinary resource path
 * instead, discoverable via the `Link: rel="legal-context"` header set on `GET /:id`.
 */
crudRouter.get('/:id/legal-context', asyncHandler(async function (req, res) {
    const id = await resolveAgreementId(res.locals.db, req.params.id);
    const baseUrl = resolvePublicBaseUrl();
    const legalContext = await buildAgreementLegalContext(res.locals.db, id, baseUrl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json(legalContext);
}));

// Advertises per-agreement LCP discovery via Link headers on the CRUD GET /:id
// route, which is defined generically inside crud.ts's buildCrudRouter and so
// can't have a header added there without threading LCP concerns into a
// resource-agnostic router. Registered before `router.use('/', crudRouter)` so
// it runs first; it only decorates GET and HEAD requests for a single path segment
// (never /:id/terms, /:id/legal-context, /:id/convert/:format, etc.) and only
// when the crud handler ends up resolving the id (status 200) — the res.json
// override lets it see the status crud.ts already set before deciding whether
// to add the header, so a 404 for an unknown agreement doesn't get a Link
// header pointing at documents that don't exist either.
// The segment is either the integer id or the percent-encoded agreement uri
// (#410). The sub-routes accept both (#446), so the links reuse the segment
// exactly as the client sent it. The targets are relative to the request URL
// (RFC 8288 section 3.1), so they stay correct when a reverse proxy publishes the
// server under a subpath. The leading `./` keeps a `:` in an agreement uri from
// being read as a URL scheme.
router.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && /^\/[^/]+$/.test(req.path)) {
        const id = req.path.slice(1);
        const originalJson = res.json.bind(res);
        res.json = ((body: unknown) => {
            if (res.statusCode === 200) {
                res.setHeader('Link', [
                    `<./${id}/legal-context>; rel="legal-context"`,
                    `<./${id}/terms>; rel="terms-of-service"`,
                ].join(', '));
            }
            return originalJson(body);
        }) as typeof res.json;
    }
    next();
});

router.use('/', crudRouter);
export default router;
