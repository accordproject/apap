import express, { Request, Response } from 'express';
import {
    McpServer,
    ResourceTemplate,
    isInitializeRequest,
    isJSONRPCRequest,
    ProtocolError,
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    type CallToolResult,
    type Resource,
    type ReadResourceResult,
} from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { z } from 'zod';
import * as crypto from "crypto";
import { InMemoryEventStore } from './inmemoryeventstore';
import { MODEL, TemplateInsertSchema } from '../db/schema';
import {
    ServiceError,
    TemplateNotFoundError,
    AgreementNotFoundError,
    AgreementConversionError,
    AgreementTriggerError,
    UpstreamApiError,
    InvalidIdentifierError,
    InvalidPayloadError,
    ValidationError,
} from '../services/errors';
import { isUriIdentifier, parseIntegerId } from '../services/identifiers';
import {
    listTemplatesWithHasMore,
    listTemplatesForDiscovery,
    getTemplateById,
    getTemplateByUri,
    createTemplate,
    createTemplateFromArchive,
} from '../services/templateService';
import { concertoValidation } from './concertovalidation';
import {
    listAgreementsWithHasMore,
    listAgreementsForDiscovery,
    getAgreementById,
    getAgreementByUri,
    resolveAgreementId,
    convertAgreement,
    triggerAgreement as triggerAgreementService,
} from '../services/agreementService';
import type { PolicyContext } from '../services/policy';
import { authorize, createLegacyPolicyContext } from '../services/policy';
import { agreementToConcerto, templateToConcerto } from './concertoSerialization';

// Forward-looking cache hints for MCP `ReadResourceResult.contents[]`, mirroring
// the shape proposed in SEP-2549 ("CacheableResult") in the MCP 2026-07-28 RC:
//   https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate
// Defaults are chosen by mutability of each resource: lists are volatile and
// per-client (private), single templates are hash-immutable (public, 5min),
// single agreements are short-lived because the row can be triggered/updated,
// and the bundled Concerto schema is immutable per deploy (public, 24h).
// Both fields are emitted alongside `uri`/`mimeType`/`text` so the SEP wire
// shape lands as-is once the SDK accepts them at the top level; the current
// SDK's request/response path is pass-through (no schema strip), so caching
// proxies see them today as forward-compatible hints. The SDK types are
// augmented in ../types/mcp-augmentation.d.ts so the spread typechecks
// without per-callsite casts.
type CacheScope = 'public' | 'private';
interface CacheHint { ttlMs: number; cacheScope: CacheScope }
export const CACHE_HINTS = {
    templateList:   { ttlMs:     60_000, cacheScope: 'private' } as CacheHint,
    templateItem:   { ttlMs:    300_000, cacheScope: 'public'  } as CacheHint,
    agreementList:  { ttlMs:     30_000, cacheScope: 'private' } as CacheHint,
    agreementItem:  { ttlMs:     30_000, cacheScope: 'private' } as CacheHint,
    schema:         { ttlMs: 86_400_000, cacheScope: 'public'  } as CacheHint,
} as const;

// Concerto typed-context hint, exposed via MCP `InitializeResult.instructions`
// and as a readable schema resource. Tells the client (and any LLM behind it)
// that response payloads are Concerto-serialized so `$class` discriminators
// can be interpreted directly against the protocol model.
//
// See accordproject/apap#185 for the discussion that motivated this. The
// empirical A/B that produced this came out at Sonnet 4.6 +0.200 / gpt-4o
// +0.383 mean score on a fixed query set.
export const SERVER_INSTRUCTIONS = [
    'Responses from this server are Concerto-serialized objects from the Accord',
    'Project Agreement Protocol (APAP). Each resource carries a `$class`',
    'discriminator (e.g. `org.accordproject.protocol@1.0.0.Template`) identifying',
    'its type and inheritance. The canonical Concerto model is available at',
    '`apap://schema/protocol.cto` and can be read for type definitions.',
    'Note: Agreement collection resources (including paged `apap://agreements`) emit',
    'outer Agreement model representations whose agreement fields conform to the',
    'Concerto format, instead of exposing only the flattened inner agreement data.',
].join(' ');

// The Concerto model is embedded in db/schema.ts as a base64 constant at
// drizzle-gen time (same source as `handlers/concertovalidation`), so no
// filesystem access is needed at runtime and no build-time file copy is
// required to serve the `apap://schema/protocol.cto` resource.
export const PROTOCOL_CTO = Buffer.from(MODEL, 'base64').toString('utf-8');

// Parses `{ limit, offset }` from RFC 6570 form-style template variables into
// safe integers for the paged resource callbacks (#217). Non-numeric, partial,
// or absent values become `undefined` so the service layer applies its own
// default (100 / 0) and clamp ([1, 100]); no double-clamp here.
//
// Strict-integer regex rejects `parseInt`-friendly garbage that would silently
// truncate: '50abc' -> undefined (not 50), '50.5' -> undefined (not 50), '1e2'
// -> undefined (not 100). Trailing whitespace is tolerated via `.trim()`.
export function pageOpts(variables: Record<string, string | string[]> | undefined): { limit?: number; offset?: number } {
    const pick = (v: string | string[] | undefined): number | undefined => {
        const raw = Array.isArray(v) ? v[0] : v;
        if (raw === undefined) return undefined;
        const trimmed = raw.trim();
        if (trimmed === '' || !/^-?\d+$/.test(trimmed)) return undefined;
        const n = Number(trimmed);
        return Number.isSafeInteger(n) ? n : undefined;
    };
    return { limit: pick(variables?.limit), offset: pick(variables?.offset) };
}

// Builds a meaningful error message from a failed API response so that MCP clients
// can tell apart a 404 (resource missing) from a 400 (bad input) or a 500 (server issue).
// Without this, every failure just says "Failed to load ..." which is impossible to debug.
export async function buildApiErrorMessage(result: globalThis.Response, context: string): Promise<string> {
    const body = await result.text().catch(() => 'No error details available');
    return `${context} (HTTP ${result.status}): ${body}`;
}

/**
 * @param error A `ServiceError` to surface back through the MCP tool protocol.
 * @return A `CallToolResult` flagged as an error so MCP clients see the structured
 * `{ code, message, details }` payload instead of a generic SDK error string.
 * @details The MCP SDK has no native typed-error channel for tool callbacks, so we put
 * the JSON payload from `error.toJSON()` into a single text content block. Clients can
 * parse it to branch on the machine-readable `code` (e.g. `TEMPLATE_NOT_FOUND`) the same
 * way the REST clients already do.
 */
export function serviceErrorToCallToolResult(error: ServiceError): CallToolResult {
    return {
        isError: true,
        content: [
            {
                type: 'text',
                text: JSON.stringify(error.toJSON()),
            },
        ],
    };
}

/**
 * @param error A `ServiceError` raised inside an MCP resource handler.
 * @return A `ProtocolError` whose `data` field carries the structured `toJSON()` payload.
 * @details Resource handlers do not have a `CallToolResult { isError }` channel, but the
 * SDK ships `ProtocolError` with a numeric JSON-RPC error code and a structured `data` field.
 * Under SDK 2.0 the old `McpError` / `ErrorCode` monolith was split into a `ProtocolError`
 * class hierarchy plus numeric code constants (`INVALID_PARAMS`, `INVALID_REQUEST`,
 * `INTERNAL_ERROR`, ...); `ProtocolError`'s `(code, message, data)` constructor is the direct
 * replacement for the removed `new McpError(code, message, data)` shape. Validation and
 * not-found errors (`400`/`404`) map to `INVALID_PARAMS`, other `4xx` client/authorization
 * errors (such as `403` `INSUFFICIENT_SCOPE`) map to `INVALID_REQUEST`, and `5xx` faults map
 * to `INTERNAL_ERROR`.
 */
export function serviceErrorToResourceError(error: ServiceError): ProtocolError {
    let code: number;
    if (error.statusCode === 400 || error.statusCode === 404) {
        code = INVALID_PARAMS;
    } else if (error.statusCode >= 400 && error.statusCode < 500) {
        code = INVALID_REQUEST;
    } else {
        code = INTERNAL_ERROR;
    }
    return new ProtocolError(code, error.message, error.toJSON());
}

/**
 * Translates any `ServiceError` thrown inside an MCP resource callback into a
 * `ProtocolError` while letting protocol and unexpected errors pass through.
 */
async function withResourceError<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (err) {
        if (err instanceof ServiceError) {
            throw serviceErrorToResourceError(err);
        }
        throw err;
    }
}

/**
 * Resolves an agreement by integer ID or resource URI, throwing `InvalidIdentifierError`
 * when the identifier is neither.
 */
async function fetchAgreementByIdentifier(context: PolicyContext, rawId: string) {
    const id = parseIntegerId(rawId);
    if (id !== undefined) {
        return getAgreementById(context, id);
    }
    if (isUriIdentifier(rawId)) {
        return getAgreementByUri(context, rawId);
    }
    throw new InvalidIdentifierError('Agreement', rawId);
}

/**
 * Resolves a template by integer ID or resource URI, throwing `InvalidIdentifierError`
 * when the identifier is neither.
 */
async function fetchTemplateByIdentifier(context: PolicyContext, rawId: string) {
    const id = parseIntegerId(rawId);
    if (id !== undefined) {
        return getTemplateById(context, id);
    }
    if (isUriIdentifier(rawId)) {
        return getTemplateByUri(context, rawId);
    }
    throw new InvalidIdentifierError('Template', rawId);
}

/**
 * Decodes a percent-encoded `ResourceTemplate` variable (e.g. `test%3A%2F%2F...`),
 * throwing `InvalidIdentifierError` on malformed percent-encoding.
 */
function decodeResourceIdentifier(typeName: string, raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        throw new InvalidIdentifierError(typeName, raw);
    }
}

/**
 * @param uri The MCP resource URI being resolved.
 * @param variables Object containing the agreementId extracted from the resource template variables.
 * @return A MCP resource payload containing the requested agreement as JSON content.
 * @details Resolves a single agreement by integer ID or URI via the agreement service.
 */
async function getAgreement(context: PolicyContext, uri: string, variables: { agreementId: string }) {
    const { agreementId } = variables;
    console.log({ type: 'fetching_agreement', agreementId });
    const url = new URL(uri);
    return withResourceError(async () => {
        const decodedId = decodeResourceIdentifier('Agreement', agreementId);
        const agreement = await fetchAgreementByIdentifier(context, decodedId);
        console.log({ type: 'fetched_agreement_success', agreementId });
        return {
            contents: [{
                uri: url.toString(),
                mimeType: "application/json",
                text: JSON.stringify(agreementToConcerto(agreement)),
                ...CACHE_HINTS.agreementItem,
            }]
        };
    });
}

/**
 * @param uri The MCP resource URI for the templates collection.
 * @return A MCP resource payload containing all templates returned by the REST API.
 * @details Loads the template collection from the local REST API and maps each
 * database row into an MCP `contents` entry with an `apap://templates/{id}` URI.
 */
// Direct service call, no HTTP loop. `listTemplatesWithHasMore` shares the
// internal `queryTemplates` helper with `listTemplates` (used by A2A), so
// fixes to authorization, clamping, or ordering propagate to both callers.
//
// Optional `opts` carries the paged-URI query variables (`{?limit,offset}`)
// per RFC 6570 form-style expansion. The service clamps to [1, 100] internally
// so we never double-clamp here; `undefined` values fall back to the same
// full-page default the bare `apap://templates` URI uses (limit=100, offset=0).
//
// `_meta.hasMore` uses a `limit + 1` lookahead query in the service layer so
// exact-multiple page sizes accurately report `hasMore: false` without forcing
// the client to issue an extra empty probe.
async function getTemplates(context: PolicyContext, uri: URL, opts: { limit?: number; offset?: number } = {}) {
    return withResourceError(async () => {
        console.log({ type: 'get_templates_requested', uri: uri.toString(), ...opts });
        const { items: templates, hasMore, nextOffset } = await listTemplatesWithHasMore(context, opts);
        console.log({ type: 'fetched_templates_success', count: templates.length, hasMore });
        return {
            _meta: { hasMore, ...(nextOffset === undefined ? {} : { nextOffset }) },
            contents: templates.map((t) => ({
                uri: `apap://templates/${t.id}`,
                mimeType: "application/json",
                text: JSON.stringify(templateToConcerto(t)),
                ...CACHE_HINTS.templateList,
            })),
        };
    });
}

/**
 * @param uri The MCP resource URI for the agreements collection.
 * @return A MCP resource payload containing all agreements returned by the REST API.
 * @details Loads the agreement collection from the local REST API and serializes
 * each item into the MCP resource format expected by agreement resources.
 */
async function getAgreements(context: PolicyContext, uri: URL, opts: { limit?: number; offset?: number } = {}) {
    return withResourceError(async () => {
        console.log({ type: 'get_agreements_requested', uri: uri.toString(), ...opts });
        const { items: agreements, hasMore, nextOffset } = await listAgreementsWithHasMore(context, opts);
        console.log({ type: 'fetched_agreements_success', count: agreements.length, hasMore });
        return {
            _meta: { hasMore, ...(nextOffset === undefined ? {} : { nextOffset }) },
            // FIX for issue #128: The previous version spread the full agreement object
            // (...a) after setting the uri field. Because the Agreement row from the
            // database carries its own `uri` property (e.g. "resource:org.accordproject..."),
            // the spread overwrote the MCP resource URI ("apap://agreements/{id}") with the
            // agreement's data URI. MCP clients then failed to resolve the resource because
            // they tried to use the wrong URI scheme.
            //
            // The ReadResourceResult `contents` array only needs { uri, mimeType, text },
            // so spreading the entire row object onto it was also polluting the content
            // with unrelated database fields. The agreement payload is already serialized
            // inside the `text` property as JSON, which is where MCP clients read it from.
            contents: agreements.map((a) => ({
                mimeType: "application/json",
                text: JSON.stringify(agreementToConcerto(a)),
                uri: `apap://agreements/${a.id}`,
                ...CACHE_HINTS.agreementList,
            })),
        };
    });
}

const DISCOVERY_METADATA = { mimeType: 'application/json' };
const SCHEMA_RESOURCE = { name: 'protocol-schema', uri: 'apap://schema/protocol.cto', mimeType: 'text/x-concerto' };
const TEMPLATES_RESOURCE = { name: 'templates', uri: 'apap://templates', ...DISCOVERY_METADATA };
const AGREEMENTS_RESOURCE = { name: 'agreements', uri: 'apap://agreements', ...DISCOVERY_METADATA };
const DISCOVERY_PAGE_SIZE = 100;

// Each position is the last returned ID, or null for an exhausted collection.
function parseDiscoveryCursor(cursor: string | undefined) {
    if (cursor === undefined) return { agreementId: undefined, templateId: undefined };
    const match = /^v1:(-|\d{1,10}):(-|\d{1,10})$/.exec(cursor);
    const invalid = () => new ProtocolError(INVALID_PARAMS, 'Invalid resources/list cursor');
    if (!match || match[0] !== cursor) throw invalid();
    const parsePosition = (value: string) => {
        if (value === '-') return null;
        const id = Number(value);
        if (id <= 0 || id > 2147483647 || String(id) !== value) throw invalid();
        return id;
    };
    const agreementId = parsePosition(match[1]);
    const templateId = parsePosition(match[2]);
    if (agreementId === null && templateId === null) throw invalid();
    return { agreementId, templateId };
}

async function listResourcesForDiscovery(context: PolicyContext, cursor: string | undefined) {
    return withResourceError(async () => {
        const { agreementId, templateId } = parseDiscoveryCursor(cursor);
        const resources: Resource[] = cursor === undefined
            ? [SCHEMA_RESOURCE, TEMPLATES_RESOURCE, AGREEMENTS_RESOURCE]
            : [];

        // Preserve both collection authorization checks on every request, even
        // when the cursor lets us skip querying an exhausted collection.
        let nextAgreementId: number | undefined;
        if (agreementId === null) {
            await authorize(context, 'agreements:list', { type: 'agreement-collection' });
        } else {
            const agreements = await listAgreementsForDiscovery(context, DISCOVERY_PAGE_SIZE + 1, agreementId);
            for (const agreement of agreements.slice(0, DISCOVERY_PAGE_SIZE)) {
                resources.push({
                    name: `agreement-${agreement.id}`,
                    uri: `apap://agreements/${agreement.id}`,
                    mimeType: DISCOVERY_METADATA.mimeType,
                });
            }
            if (agreements.length > DISCOVERY_PAGE_SIZE) {
                nextAgreementId = agreements[DISCOVERY_PAGE_SIZE - 1].id;
            }
        }

        // Keyset pagination reads live data. Deleting earlier rows cannot shift
        // later rows. A fresh walk picks up inserts behind a cursor or in an
        // exhausted collection.
        let nextTemplateId: number | undefined;
        if (templateId === null) {
            await authorize(context, 'templates:list', { type: 'template-collection' });
        } else {
            const templates = await listTemplatesForDiscovery(context, DISCOVERY_PAGE_SIZE + 1, templateId);
            for (const template of templates.slice(0, DISCOVERY_PAGE_SIZE)) {
                resources.push({
                    name: `template-${template.id}`,
                    uri: `apap://templates/${template.id}`,
                    mimeType: DISCOVERY_METADATA.mimeType,
                    ...(template.description == null ? {} : { description: template.description }),
                });
            }
            if (templates.length > DISCOVERY_PAGE_SIZE) {
                nextTemplateId = templates[DISCOVERY_PAGE_SIZE - 1].id;
            }
        }
        if (nextAgreementId !== undefined || nextTemplateId !== undefined) {
            return { resources, nextCursor: `v1:${nextAgreementId ?? '-'}:${nextTemplateId ?? '-'}` };
        }
        return { resources };
    });
}

/**
 * @return A fully configured MCP server instance with the current resources,
 * tools, and transport-facing capabilities registered.
 * @details Creates a new MCP server and registers the template and agreement
 * resources, resource templates, and tool handlers currently exposed by APAP.
 */
export const getServer = (context: PolicyContext) => {
    const server = new McpServer({
        name: 'apap-mcp-server',
        version: '1.0.0',
    }, { capabilities: { logging: {} }, instructions: SERVER_INSTRUCTIONS });

    // register the Concerto protocol model as a readable resource so a
    // client (or any LLM behind it) can resolve `$class` discriminators to
    // type definitions without external lookup.
    // SDK 2.0 renamed `.resource()` / `.tool()` to `.registerResource()` /
    // `.registerTool()` and requires a `config` object between the URI and
    // the callback (title/description/mimeType/etc.).
    server.registerResource(
        SCHEMA_RESOURCE.name,
        SCHEMA_RESOURCE.uri,
        { mimeType: SCHEMA_RESOURCE.mimeType },
        async (uri: URL): Promise<ReadResourceResult> => ({
            contents: [{
                uri: uri.toString(),
                mimeType: "text/x-concerto",
                text: PROTOCOL_CTO,
                ...CACHE_HINTS.schema,
            }],
        }),
    );

    // register the templates. NOTE (#217 dispatch order): the SDK checks these
    // exact-string static resources BEFORE iterating the `{?limit,offset}`
    // templates registered below. Keep them registered; without them, a bare
    // `apap://templates` read would fall through to the paged template's regex
    // (which requires both params non-empty) and surface as
    // ResourceNotFoundError, breaking backwards-compat for clients that page
    // via the default full-page URI.
    server.registerResource(
        TEMPLATES_RESOURCE.name,
        TEMPLATES_RESOURCE.uri,
        { mimeType: TEMPLATES_RESOURCE.mimeType },
        (uri: URL) => getTemplates(context, uri),
    );

    // register the agreements (see #217 dispatch-order note on templates above).
    server.registerResource(
        AGREEMENTS_RESOURCE.name,
        AGREEMENTS_RESOURCE.uri,
        { mimeType: AGREEMENTS_RESOURCE.mimeType },
        (uri: URL) => getAgreements(context, uri),
    );

    // Paged variants for #217: RFC 6570 form-style query expansion
    // (`{?limit,offset}`). The SDK dispatcher (mcp.mjs `resources/read`) checks
    // exact-string static resources first, then iterates registered templates
    // and calls `UriTemplate.match(uri)`. Bare `apap://templates` still hits the
    // static resource above; `apap://templates?limit=50&offset=100` hits the
    // template below. Callback receives `{ limit, offset }` as string variables;
    // `pageOpts` coerces to safe integers or `undefined`, and the service layer
    // applies its own default (100 / 0) and clamp ([1, 100]). Today the SDK's
    // UriTemplate regex requires both params present + non-empty, so out-of-band
    // URIs (`?limit=&offset=` or `?limit=50` alone) surface as
    // ResourceNotFoundError before the callback ever runs (pinned in tests).
    // `pageOpts` returning `undefined` for empty/absent values is defensive
    // coverage for the day the SDK loosens that regex.
    server.registerResource(
        'templates-page',
        new ResourceTemplate('apap://templates{?limit,offset}', { list: undefined }),
        { title: 'Templates (paged)', mimeType: 'application/json' },
        (uri: URL, variables: Record<string, string | string[]>) =>
            getTemplates(context, uri, pageOpts(variables)),
    );

    server.registerResource(
        'agreements-page',
        new ResourceTemplate('apap://agreements{?limit,offset}', { list: undefined }),
        { title: 'Agreements (paged)', mimeType: 'application/json' },
        (uri: URL, variables: Record<string, string | string[]>) =>
            getAgreements(context, uri, pageOpts(variables)),
    );

    // register resource template for agreements
    server.registerResource(
        "agreement",
        new ResourceTemplate("apap://agreements/{agreementId}", { list: undefined }),
        DISCOVERY_METADATA,
        async (uri: URL, variables: Record<string, string | string[]>) => {
            const agreementId = String(variables.agreementId);
            return await getAgreement(context, uri.toString(), { agreementId });
        }
    );

    // register resource template for templates
    server.registerResource(
        "template",
        new ResourceTemplate("apap://templates/{templateId}", { list: undefined }),
        DISCOVERY_METADATA,
        async (uri: URL, variables: Record<string, string | string[]>) => {
            const templateId = String(variables.templateId);
            return withResourceError(async () => {
                const decodedId = decodeResourceIdentifier('Template', templateId);
                const template = await fetchTemplateByIdentifier(context, decodedId);
                return {
                    contents: [{
                        uri: uri.toString(),
                        mimeType: "application/json",
                        text: JSON.stringify(templateToConcerto(template)),
                        ...CACHE_HINTS.templateItem,
                    }]
                };
            });
        }
    );

    // register the format conversion tool.
    // SDK 2.0's `.registerTool()` bundles description, inputSchema, and
    // annotations into a single `config` object; the handler's arg shape
    // is inferred from `inputSchema` (a Zod raw shape auto-wrapped by the SDK).
    server.registerTool(
        "convert-agreement-to-format",
        {
            description: "Converts an existing agreement to an output format",
            // ponytail: cast to any because project zod (v3.24) and SDK bundled zod (v4.4)
            // are separate instances; TypeScript sees ZodString-v3 and ZodString-v4 as
            // distinct types. Runtime is fine (SDK accepts any zod raw shape). Upgrade
            // project zod to v4 as a follow-up to remove the cast.
            inputSchema: { agreementId: z.string(), format: z.enum(['html', 'markdown']) } as any,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ agreementId, format }: { agreementId: string; format: 'html' | 'markdown' }): Promise<CallToolResult> => {
            try {
                const id = await resolveAgreementId(context, agreementId, 'agreements:convert');
                const text = await convertAgreement(context, id, format);
                return {
                    content: [{ type: "text", text }]
                };
            } catch (error) {
                if (error instanceof ServiceError) {
                    return serviceErrorToCallToolResult(error);
                }
                throw error;
            }
        }
    );

    // register the trigger tool
    server.registerTool(
        "trigger-agreement",
        {
            description: `Sends a JSON request object (or JSON string) to an existing agreement, evaluating the logic of the agreement against the input data.
The schema for the JSON object must be one of the transaction types which extend 'Request' defined in the model for the agreement's template.
Refer to the agreement's template model to determine which fields are required or optional.`,
            inputSchema: {
                agreementId: z.string(),
                payload: z.union([z.record(z.string(), z.unknown()), z.string()]),
            } as any,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        async ({ agreementId, payload }: { agreementId: string; payload: Record<string, unknown> | string }): Promise<CallToolResult> => {
            let parsedPayload: unknown = payload;
            if (typeof payload === 'string') {
                try {
                    parsedPayload = JSON.parse(payload);
                } catch {
                    return serviceErrorToCallToolResult(
                        new InvalidPayloadError('Payload must be valid JSON', { agreementId }),
                    );
                }
            }
            if (typeof parsedPayload !== 'object' || parsedPayload === null || Array.isArray(parsedPayload)) {
                return serviceErrorToCallToolResult(
                    new InvalidPayloadError('Payload must be a JSON object', { agreementId }),
                );
            }
            try {
                const id = await resolveAgreementId(context, agreementId, 'agreements:trigger');
                const result = await triggerAgreementService(context, id, parsedPayload);
                return {
                    content: [{ type: "text", text: JSON.stringify(result) }]
                };
            } catch (error) {
                if (error instanceof ServiceError) {
                    return serviceErrorToCallToolResult(error);
                }
                throw error;
            }
        }
    );

    // register the getTemplate tool
    server.registerTool(
        'getTemplate',
        {
            description: 'Retrieve a template by ID or URI',
            inputSchema: { templateId: z.string() } as any,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ templateId }: { templateId: string }): Promise<CallToolResult> => {
            try {
                const template = await fetchTemplateByIdentifier(context, templateId);
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(templateToConcerto(template))
                    }]
                };
            } catch (err) {
                if (err instanceof ServiceError) {
                    return serviceErrorToCallToolResult(err);
                }
                throw err;
            }
        }
    );

    // register the getAgreement tool
    server.registerTool(
        'getAgreement',
        {
            description: 'Retrieve an agreement by ID or URI',
            inputSchema: { agreementId: z.string() } as any,
            annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
        },
        async ({ agreementId }: { agreementId: string }): Promise<CallToolResult> => {
            try {
                const agreement = await fetchAgreementByIdentifier(context, agreementId);
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(agreementToConcerto(agreement))
                    }]
                };
            } catch (err) {
                if (err instanceof ServiceError) {
                    return serviceErrorToCallToolResult(err);
                }
                throw err;
            }
        }
    );

    // register the create-template tool
    server.registerTool(
        'create-template',
        {
            description: 'Create and register a new template from either a base64-encoded .cta archive or structured template JSON.',
            inputSchema: {
                archive: z.string().optional().describe('Base64-encoded .cta archive file contents.'),
                template: z.union([z.string(), z.record(z.string(), z.any())]).optional().describe('Structured template object or JSON string containing uri, version, templateModel ($class), text, etc.'),
            } as any,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
        },
        async (args: { archive?: string; template?: string | Record<string, any> }): Promise<CallToolResult> => {
            if (!args || (!args.archive && !args.template)) {
                return serviceErrorToCallToolResult(
                    new InvalidPayloadError('Must provide either archive (base64 string) or template payload')
                );
            }

            try {
                let created;
                if (args.archive) {
                    if (typeof args.archive !== 'string' || args.archive.trim() === '') {
                        return serviceErrorToCallToolResult(
                            new InvalidPayloadError('Archive payload must be a non-empty base64 string')
                        );
                    }
                    const buffer = Buffer.from(args.archive, 'base64');
                    if (buffer.length === 0) {
                        return serviceErrorToCallToolResult(
                            new InvalidPayloadError('Archive payload cannot be empty')
                        );
                    }
                    created = await createTemplateFromArchive(context, buffer);
                } else {
                    let templatePayload: any = args.template;
                    if (typeof templatePayload === 'string') {
                        try {
                            templatePayload = JSON.parse(templatePayload);
                        } catch {
                            return serviceErrorToCallToolResult(
                                new InvalidPayloadError('Template payload must be valid JSON')
                            );
                        }
                    }

                    if (!templatePayload || typeof templatePayload !== 'object' || Array.isArray(templatePayload)) {
                        return serviceErrorToCallToolResult(
                            new InvalidPayloadError('Template payload must be an object')
                        );
                    }

                    const zodValidation = (TemplateInsertSchema as any).safeParse(templatePayload);
                    if (!zodValidation.success) {
                        return serviceErrorToCallToolResult(
                            new InvalidPayloadError('Template schema validation failed', {
                                issues: zodValidation.error.issues,
                            })
                        );
                    }

                    const concertoRes = await concertoValidation('Template', templatePayload);
                    if (!concertoRes.success) {
                        return serviceErrorToCallToolResult(
                            new ValidationError('Template validation failed', {
                                errors: concertoRes.error?.errors ?? [],
                            })
                        );
                    }

                    created = await createTemplate(context, templatePayload);
                }

                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify(templateToConcerto(created))
                    }]
                };
            } catch (err) {
                if (err instanceof ServiceError) {
                    return serviceErrorToCallToolResult(err);
                }
                throw err;
            }
        }
    );

    // The SDK's default discovery handler has no cursor support. Replace just
    // that method after resource registration installs the default handlers.
    server.server.setRequestHandler('resources/list', ({ params }) =>
        listResourcesForDiscovery(context, params?.cursor),
    );

    return server;
};


// Exported for testing purposes.
// SDK 2.0 dropped `SSEServerTransport`; the map now only holds Streamable HTTP
// transports (single-type record, no union).
export const transports: Record<string, NodeStreamableHTTPServerTransport> = Object.create(null);

export const sessionLastActivity: Record<string, number> = Object.create(null);

// Initializations reserve capacity before the transport is added to `transports`.
// This closes the race where concurrent requests all pass the active-session check.
let pendingSessionInitializations = 0;

const MAX_TIMEOUT_MS = 2147483647; // Node.js max 32-bit signed integer for timers

export const parseEnvMs = (val: string | undefined, defaultValue: number): number => {
    if (val === undefined || val.trim() === '') return defaultValue;
    const parsed = Number(val);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
        throw new Error(`MCP timeout configuration must be a positive integer no greater than ${MAX_TIMEOUT_MS}.`);
    }
    return parsed;
};

const SESSION_TIMEOUT_MS = parseEnvMs(process.env.SESSION_TIMEOUT_MS, 30 * 60 * 1000); // 30 minutes
const CLEANUP_INTERVAL_MS = parseEnvMs(process.env.CLEANUP_INTERVAL_MS, 5 * 60 * 1000); // 5 minutes
export const DEFAULT_MAX_MCP_SESSIONS = 1000;
export const MAX_MCP_SESSIONS = parseEnvMs(process.env.MCP_MAX_SESSIONS, DEFAULT_MAX_MCP_SESSIONS);

export let sessionCleanupInterval: NodeJS.Timeout | undefined;

/**
 * Closes and removes a single MCP session, logging its idle duration.
 */
function evictSession(sessionId: string, idleMs: number): void {
    console.log({
        type: 'session_cleanup',
        sessionId,
        idleMs,
        reason: 'idle_timeout'
    });
    const transport = transports[sessionId];
    if (transport) {
        try {
            transport.close?.();
        } catch (err) {
            console.error({ type: 'transport_close_error', sessionId, error: err instanceof Error ? err.message : String(err) });
        }
    }
    delete transports[sessionId];
    delete sessionLastActivity[sessionId];
}

/**
 * Evicts an MCP session if its idle time exceeds `SESSION_TIMEOUT_MS`.
 * Returns `true` when the session was evicted.
 */
function evictIfExpired(sessionId: string, now: number): boolean {
    const lastActivity = sessionLastActivity[sessionId];
    if (lastActivity !== undefined && now - lastActivity > SESSION_TIMEOUT_MS) {
        evictSession(sessionId, now - lastActivity);
        return true;
    }
    return false;
}

/**
 * Evicts idle MCP sessions whose last activity exceeded `SESSION_TIMEOUT_MS`.
 */
export function evictExpiredSessions(now: number = Date.now()): void {
    for (const sessionId of Object.keys(transports)) {
        evictIfExpired(sessionId, now);
    }
}

/**
 * Starts the periodic cleanup of idle sessions.
 * Prevents unbounded memory growth when clients
 * disconnect uncleanly without triggering onclose.
 */
export function startSessionCleanup(): void {
    if (sessionCleanupInterval) {
        clearInterval(sessionCleanupInterval);
    }
    sessionCleanupInterval = setInterval(() => {
        evictExpiredSessions();
    }, CLEANUP_INTERVAL_MS);

    // Prevent interval from blocking process exit
    sessionCleanupInterval.unref();
}

const LOCAL_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validates the HTTP `Origin` header for MCP Streamable HTTP requests to prevent
 * DNS rebinding attacks (per MCP Streamable HTTP 2025-03-26 Security Warning).
 *
 * Non-browser MCP clients (Claude Desktop, Cursor, CLI, tests) omit `Origin` and
 * are allowed. When present, `Origin` must be an `http:`/`https:` origin without
 * credentials targeting a local loopback host or an entry in `MCP_ALLOWED_ORIGINS`.
 */
export function isAllowedMcpOrigin(
    originHeader: string | string[] | undefined,
    allowedOriginsEnv: string | undefined = process.env.MCP_ALLOWED_ORIGINS,
): boolean {
    if (originHeader === undefined) {
        return true;
    }
    if (typeof originHeader !== 'string' || originHeader.trim() === '') {
        return false;
    }

    let parsed: URL;
    try {
        parsed = new URL(originHeader);
    } catch {
        return false;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
    }
    if (parsed.username || parsed.password) {
        return false;
    }

    if (LOCAL_LOOPBACK_HOSTS.has(parsed.hostname)) {
        return true;
    }

    if (allowedOriginsEnv) {
        const configured = allowedOriginsEnv
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
        for (const entry of configured) {
            try {
                if (new URL(entry).origin === parsed.origin) {
                    return true;
                }
            } catch {
                // Ignore malformed configured origin entries
            }
        }
    }

    return false;
}

//=============================================================================
// STREAMABLE HTTP TRANSPORT (PROTOCOL VERSION 2025-03-26)
//
// SSE transport (`GET /sse` + `POST /messages`) was removed alongside the
// SDK 1.x -> 2.x migration: `@modelcontextprotocol/server@2.0.0` no longer
// exports `SSEServerTransport`. Only Streamable HTTP remains.
//=============================================================================

/**
 * Extracts a valid JSON-RPC 2.0 request identifier from an incoming request body.
 * According to JSON-RPC 2.0 (Section 5), an identifier MUST be a String,
 * Number, or NULL. If the id is not present or cannot be determined (e.g. missing,
 * non-object body, or invalid type), null is returned.
 */
export const getRequestId = (body: unknown): string | number | null => {
    const id = (body as { id?: unknown } | null | undefined)?.id;
    if (typeof id === 'string' || (typeof id === 'number' && !Number.isNaN(id))) {
        return id;
    }
    return null;
};

const router = express.Router();

/**
 * @param req The incoming Express request for the Streamable HTTP MCP endpoint.
 * @param res The Express response used to return JSON-RPC output.
 * @return Resolves after the request has been processed or an error response has been written.
 * @details Handles all `/mcp` traffic for the Streamable HTTP transport. The handler
 * reuses an existing session transport when a valid `mcp-session-id` is supplied, creates
 * a new transport during MCP initialization requests, and rejects invalid session usage.
 */
router.all('/mcp', async (req: Request, res: Response) => {
    let releaseSessionReservation: (() => void) | undefined;
    let createdTransport: NodeStreamableHTTPServerTransport | undefined;
    let initializedSessionId: string | undefined;
    const cleanupFailedInitialization = async () => {
        if (!createdTransport) {
            return;
        }
        const transportToClose = createdTransport;
        const sid = initializedSessionId ?? transportToClose.sessionId;
        createdTransport = undefined;
        // Clear the registry before calling close() so a throwing close() cannot strand capacity.
        if (sid) {
            delete transports[sid];
            delete sessionLastActivity[sid];
        }
        if (!res.headersSent) {
            res.removeHeader('mcp-session-id');
        }
        try {
            await transportToClose.close?.();
        } catch (closeErr) {
            console.error({
                type: 'transport_close_error',
                sessionId: sid,
                error: closeErr instanceof Error ? closeErr.message : String(closeErr),
            });
        }
    };
    // Structured log without PII
    console.log({ type: 'mcp_request', method: req.method, path: '/mcp' });

    if (!isAllowedMcpOrigin(req.headers.origin)) {
        console.warn({ type: 'mcp_origin_rejected' });
        res.status(403).json({
            jsonrpc: '2.0',
            error: {
                code: -32000,
                message: 'Forbidden: Origin not allowed',
            },
            id: getRequestId(req.body),
        });
        return;
    }

    try {
        // Check for existing session ID
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        let transport: NodeStreamableHTTPServerTransport;

        if (sessionId) {
            const now = Date.now();
            if (transports[sessionId] && !evictIfExpired(sessionId, now)) {
                // Reuse existing transport (map is now single-type: only Streamable HTTP).
                transport = transports[sessionId];
                // Update last activity on every request
                sessionLastActivity[sessionId] = now;
            } else {
                console.log({ type: 'unknown_mcp_session', sessionId });
                // Session expired or unknown - Streamable HTTP spec requires 404 Not Found so client re-initializes
                res.status(404).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Session not found or expired',
                    },
                    id: getRequestId(req.body),
                });
                return;
            }
        } else if (!sessionId && req.method === 'POST' && isJSONRPCRequest(req.body) && isInitializeRequest(req.body)) {
            evictExpiredSessions();
            const maxSessions = parseEnvMs(process.env.MCP_MAX_SESSIONS, MAX_MCP_SESSIONS);
            const activeAndPendingSessions = Object.keys(transports).length + pendingSessionInitializations;
            if (activeAndPendingSessions >= maxSessions) {
                console.warn({ type: 'mcp_session_limit_reached', activeSessions: activeAndPendingSessions, maxSessions });
                res.status(503).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Service Unavailable: Maximum active MCP session limit reached',
                    },
                    id: getRequestId(req.body),
                });
                return;
            }

            // Reserve synchronously before any async setup so overlapping
            // initialize requests cannot all claim the same remaining slot.
            pendingSessionInitializations += 1;
            let reservationHeld = true;
            releaseSessionReservation = () => {
                if (reservationHeld) {
                    pendingSessionInitializations -= 1;
                    reservationHeld = false;
                }
            };

            const eventStore = new InMemoryEventStore();
            transport = new NodeStreamableHTTPServerTransport({
                sessionIdGenerator: () => (crypto as any).randomUUID(),
                eventStore, // Enable resumability
                onsessioninitialized: (sessionId) => {
                    // Store the transport by session ID when session is initialized
                    releaseSessionReservation?.();
                    initializedSessionId = sessionId;
                    console.log({ type: 'streamable_http_session_initialized', sessionId });
                    transports[sessionId] = transport;
                    sessionLastActivity[sessionId] = Date.now();
                    res.setHeader('mcp-session-id', sessionId);
                }
            });
            createdTransport = transport;

            // Set up onclose handler to clean up transport when closed
            transport.onclose = () => {
                releaseSessionReservation?.();
                const sid = transport.sessionId;
                if (sid) {
                    delete transports[sid];
                    delete sessionLastActivity[sid];
                    console.log({
                        type: 'session_closed',
                        sessionId: sid,
                        reason: 'transport_onclose'
                    });
                }
            };

            // Connect the transport to the MCP server
            const context = res.locals.policyContext ?? createLegacyPolicyContext(res.locals.db);
            const server = getServer(context);
            await server.connect(transport);
            console.log({ type: 'connected_server_to_transport' });
        } else {
            console.log({ type: 'invalid_mcp_request' });
            // Missing session ID and not an initialize request
            res.status(400).json({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided and not an initialize request',
                },
                id: getRequestId(req.body),
            });
            return;
        }

        // Handle the request with the transport
        await transport.handleRequest(req, res, req.body);
        if (createdTransport && initializedSessionId && res.statusCode >= 400) {
            await cleanupFailedInitialization();
        }
        console.log({ type: 'transport_handled_request' });
    } catch (error) {
        await cleanupFailedInitialization();
        console.error({ type: 'mcp_request_failed', error: error instanceof Error ? error.message : String(error) });
        if (!res.headersSent) {
            res.status(500).json({
                jsonrpc: '2.0',
                error: {
                    code: -32603,
                    message: 'Internal server error',
                },
                id: getRequestId(req.body),
            });
        }
    } finally {
        releaseSessionReservation?.();
    }
});

export default router;
