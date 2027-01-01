import request from 'supertest';
import express from 'express';
import { jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

// Mock crypto.randomUUID
jest.mock('crypto', () => {
    const actualCrypto = jest.requireActual('crypto') as any;
    return {
        ...actualCrypto,
        randomUUID: jest.fn().mockReturnValue('test-session-123')
    };
});

// Mock the InMemoryEventStore before importing the router
jest.mock('./inmemoryeventstore', () => {
    return {
        InMemoryEventStore: jest.fn().mockImplementation(() => ({
            storeEvent: jest.fn<any>().mockResolvedValue('event-1'),
            replayEventsAfter: jest.fn<any>().mockResolvedValue(undefined),
        })),
    };
});

jest.mock('./templatebuilder', () => {
    const actual = jest.requireActual('./templatebuilder') as any;
    return {
        ...actual,
        templateFromDatabase: jest.fn(),
    };
});

import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import * as templateBuilder from './templatebuilder';

import mcpRouter, {
    getServer,
    serviceErrorToCallToolResult,
    serviceErrorToResourceError,
    buildApiErrorMessage,
    pageOpts,
    getRequestId,
    parseEnvMs,
    PROTOCOL_CTO,
    SERVER_INSTRUCTIONS,
    CACHE_HINTS,
    transports,
    sessionLastActivity,
    isAllowedMcpOrigin,
    evictExpiredSessions,
} from './mcp';
import {
    agreementToConcerto,
    templateToConcerto,
    toJsonScalar,
} from './concertoSerialization';
import { Agreement, Template } from '../db/schema';
import { ModelManager, Factory, Serializer } from '@accordproject/concerto-core';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { ProtocolError, ProtocolErrorCode, InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { InMemoryEventStore } from './inmemoryeventstore';
import { validateAgreementBody } from '../services/agreementService';
import {
    AgreementConversionError,
    AgreementNotFoundError,
    InvalidIdentifierError,
    ServiceError,
    TemplateNotFoundError,
} from '../services/errors';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { createLegacyPolicyContext, registerAuthorizationPolicy } from '../services/policy';

const mockedTemplateBuilder = templateBuilder as jest.Mocked<typeof templateBuilder>;

async function createLateDeliveryTemplate(): Promise<ApTemplate> {
    const templatePath = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
    const zip = new AdmZip();
    const packageJson = JSON.parse(fs.readFileSync(path.join(templatePath, 'package.json'), 'utf8'));
    zip.addFile('package.json', Buffer.from(JSON.stringify(packageJson), 'utf8'));
    const grammarText = fs.readFileSync(path.join(templatePath, 'text/grammar.tem.md'), 'utf8');
    zip.addFile('text/grammar.tem.md', Buffer.from(grammarText, 'utf8'));
    const modelFiles = fs.readdirSync(path.join(templatePath, 'model'));
    modelFiles.forEach(file => {
        const modelContent = fs.readFileSync(path.join(templatePath, 'model', file), 'utf8');
        zip.addFile(`model/${file}`, Buffer.from(modelContent, 'utf8'));
    });
    const logicPath = path.join(templatePath, 'logic');
    if (fs.existsSync(logicPath)) {
        const logicFiles = fs.readdirSync(logicPath).filter(f => f.endsWith('.ts') || f.endsWith('.js'));
        logicFiles.forEach(file => {
            const logicContent = fs.readFileSync(path.join(logicPath, file), 'utf8');
            zip.addFile(`logic/${file}`, Buffer.from(logicContent, 'utf8'));
        });
    }
    const buffer = zip.toBuffer();
    return await ApTemplate.fromArchive(buffer, { offline: true });
}

function createMockDb() {
    const mock: any = {
        _returnValue: [] as any[],
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        for: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        returning: jest.fn(function (this: any) {
            return Promise.resolve(this._returnValue);
        }),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        delete: jest.fn().mockReturnThis(),
        // triggerAgreement wraps init + trigger + state-write in a transaction
        // and re-reads the agreement FOR UPDATE under it. Hand the callback the
        // same mock so it behaves as its own transaction handle.
        transaction: jest.fn(function (this: any, cb: any) { return cb(this); }),
    };
    mock.then = function (onFulfilled: any, onRejected: any) {
        return Promise.resolve(this._returnValue).then(onFulfilled, onRejected);
    };
    mock._setReturn = (val: any[]) => { mock._returnValue = val; };
    return mock;
}

function createDiscoveryDb(agreementCount: number, templateCount: number) {
    const agreements = Array.from({ length: agreementCount }, (_, index) => ({
        id: index + 1,
        uri: `urn:agreement:${index + 1}`,
        data: { value: index + 1 },
        state: { revision: index + 1 },
        agreementStatus: 'DRAFT',
        templateHash: 'fixture-template-hash',
        signatures: [{ signer: 'fixture-signer' }],
        agreementParties: [{ name: 'Fixture Party' }],
    }));
    const templates = Array.from({ length: templateCount }, (_, index) => ({
        id: index + 1,
        uri: `urn:template:${index + 1}`,
        description: index % 2 === 0 ? 'A template description' : null,
        hash: 'fixture-template-hash',
        text: { templateText: 'Fixture template text' },
        metadata: { version: '1.0.0' },
    }));
    const queries = jest.fn((table: unknown, limit: number, columns?: string[]) => ({ table, limit, columns }));
    const dialect = new PgDialect();
    const db = {
        select: (fields?: Record<string, unknown>) => ({
            from(table: typeof Agreement | typeof Template) {
                const allRows = table === Agreement ? agreements : templates;
                const rows = fields
                    ? allRows.map(row => Object.fromEntries(
                        Object.keys(fields).map(key => [key, (row as Record<string, unknown>)[key]]),
                    ) as (typeof allRows)[number])
                    : allRows;
                let filtered: Array<(typeof rows)[number]> = rows;
                return {
                    where(predicate: Parameters<PgDialect['sqlToQuery']>[0] | undefined) {
                        if (predicate) {
                            const { sql, params } = dialect.sqlToQuery(predicate);
                            const id = Number(params[0]);
                            // These suffixes depend on Drizzle's compiled SQL format. Recheck them when upgrading Drizzle.
                            if (sql.endsWith('> $1')) filtered = rows.filter(row => row.id > id);
                            else if (sql.endsWith('= $1')) filtered = rows.filter(row => row.id === id);
                            else throw new Error(`Unexpected discovery test predicate: ${sql}`);
                        }
                        return this;
                    },
                    orderBy() { return this; },
                    limit(limit: number) {
                        queries(table, limit, fields && Object.keys(fields));
                        return Promise.resolve(filtered.slice(0, limit));
                    },
                };
            },
        }),
    };
    return { db, queries, agreements, templates };
}

// Helper to create a mock failed Response. Only the fields buildApiErrorMessage
// actually reads (ok, status, text) need to be present; the cast is safe because
// the function never touches the rest of the Response surface.
function mockFailedResponse(status: number, body: string): globalThis.Response {
    return {
        ok: false,
        status,
        text: async () => body,
        json: async () => JSON.parse(body),
    } as unknown as globalThis.Response;
}

describe('MCP Error Handling - buildApiErrorMessage', () => {

    it('should include HTTP 404 status when a resource is not found', async () => {
        const result = mockFailedResponse(404, '{"error": "Template not found"}');
        const msg = await buildApiErrorMessage(result, "Failed to load template 'late-delivery'");

        expect(msg).toContain('HTTP 404');
        expect(msg).toContain("Failed to load template 'late-delivery'");
        expect(msg).toContain('Template not found');
    });

    it('should include HTTP 400 status for validation errors', async () => {
        const result = mockFailedResponse(400, '{"error": "Invalid Concerto model"}');
        const msg = await buildApiErrorMessage(result, 'Failed to trigger agreement');

        expect(msg).toContain('HTTP 400');
        expect(msg).toContain('Invalid Concerto model');
    });

    it('should include HTTP 500 status for server errors', async () => {
        const result = mockFailedResponse(500, 'Internal Server Error');
        const msg = await buildApiErrorMessage(result, 'Failed to load agreements');

        expect(msg).toContain('HTTP 500');
        expect(msg).toContain('Internal Server Error');
    });

    it('should handle response body read failure gracefully', async () => {
        const result = {
            ok: false,
            status: 502,
            // Simulate a body that can't be read (stream already consumed, network error, etc.)
            text: async () => { throw new Error('body stream already read'); },
        } as unknown as globalThis.Response;
        const msg = await buildApiErrorMessage(result, 'Failed to convert agreement');

        expect(msg).toContain('HTTP 502');
        expect(msg).toContain('No error details available');
    });

    it('should preserve resource identifiers in error context', async () => {
        const result = mockFailedResponse(404, 'Not found');
        const msg = await buildApiErrorMessage(result, "Failed to load agreement 'agreement-abc-123'");

        expect(msg).toContain('agreement-abc-123');
        expect(msg).toContain('HTTP 404');
    });

    it('should include format info for conversion failures', async () => {
        const result = mockFailedResponse(422, '{"error": "Unsupported output format"}');
        const msg = await buildApiErrorMessage(result, "Failed to convert agreement 'agr-1' to pdf");

        expect(msg).toContain('agr-1');
        expect(msg).toContain('pdf');
        expect(msg).toContain('HTTP 422');
    });
});

describe('MCP Error Handling - error distinctness', () => {

    // The whole point of this fix: a 404, 400, and 500 should produce
    // different error messages so an MCP client can tell them apart
    it('should produce different messages for 404 vs 400 vs 500', async () => {
        const ctx = 'Failed to load template';

        const msg404 = await buildApiErrorMessage(
            mockFailedResponse(404, 'Not found'), ctx
        );
        const msg400 = await buildApiErrorMessage(
            mockFailedResponse(400, 'Validation failed'), ctx
        );
        const msg500 = await buildApiErrorMessage(
            mockFailedResponse(500, 'Internal error'), ctx
        );

        // All three must be distinct strings
        expect(msg404).not.toEqual(msg400);
        expect(msg400).not.toEqual(msg500);
        expect(msg404).not.toEqual(msg500);

        // Each contains its own status code
        expect(msg404).toContain('404');
        expect(msg400).toContain('400');
        expect(msg500).toContain('500');
    });

    // Make sure we didn't accidentally break the original context message
    it('should always start with the context string', async () => {
        const contexts = [
            "Failed to load template 'my-template'",
            "Failed to load agreement 'my-agreement'",
            "Failed to trigger agreement 'agr-99'",
            "Failed to convert agreement 'agr-1' to html",
            'Failed to load templates',
            'Failed to load agreements',
        ];

        for (const ctx of contexts) {
            const msg = await buildApiErrorMessage(
                mockFailedResponse(500, 'error'), ctx
            );
            expect(msg.startsWith(ctx)).toBe(true);
        }
    });
});

describe('mcp typed error helpers', () => {
    describe('serviceErrorToCallToolResult', () => {
        it('wraps a TemplateNotFoundError in an isError CallToolResult', () => {
            const err = new TemplateNotFoundError('tmpl-42');
            const result = serviceErrorToCallToolResult(err);

            expect(result.isError).toBe(true);
            expect(Array.isArray(result.content)).toBe(true);
            expect(result.content).toHaveLength(1);
            const block = (result.content as any[])[0];
            expect(block.type).toBe('text');

            const parsed = JSON.parse(block.text);
            expect(parsed.error.code).toBe('TEMPLATE_NOT_FOUND');
            expect(parsed.error.message).toContain('tmpl-42');
            expect(parsed.error.details).toEqual({ identifier: 'tmpl-42' });
        });

        it('preserves the AGREEMENT_NOT_FOUND code and identifier', () => {
            const err = new AgreementNotFoundError('999');
            const result = serviceErrorToCallToolResult(err);

            const parsed = JSON.parse((result.content as any[])[0].text);
            expect(parsed.error.code).toBe('AGREEMENT_NOT_FOUND');
            expect(parsed.error.details.identifier).toBe('999');
        });

        it('carries AGREEMENT_CONVERSION_FAILED details through to the wire payload', () => {
            const err = new AgreementConversionError('7', 'pdf', 'no renderer for pdf');
            const result = serviceErrorToCallToolResult(err);

            const parsed = JSON.parse((result.content as any[])[0].text);
            expect(parsed.error.code).toBe('AGREEMENT_CONVERSION_FAILED');
            expect(parsed.error.details).toEqual({
                agreementId: '7',
                format: 'pdf',
                reason: 'no renderer for pdf',
            });
        });
    });

    describe('serviceErrorToResourceError', () => {
        it('returns an ProtocolError with InvalidParams code for 404-style ServiceErrors', () => {
            const err = new TemplateNotFoundError('tmpl-1');
            const wrapped = serviceErrorToResourceError(err);

            expect(wrapped).toBeInstanceOf(ProtocolError);
            expect(wrapped.code).toBe(ProtocolErrorCode.InvalidParams);
            expect(wrapped.message).toContain('tmpl-1');

            const data = wrapped.data as { error: { code: string; message: string; details?: unknown } };
            expect(data.error.code).toBe('TEMPLATE_NOT_FOUND');
            expect(data.error.message).toContain('tmpl-1');
        });

        it('returns an ProtocolError with InvalidParams code for 400-style ServiceErrors', () => {
            const err = new InvalidIdentifierError('Agreement', 'abc');
            const wrapped = serviceErrorToResourceError(err);

            expect(wrapped).toBeInstanceOf(ProtocolError);
            expect(wrapped.code).toBe(ProtocolErrorCode.InvalidParams);
            expect(wrapped.message).toContain('Invalid Agreement identifier');

            const data = wrapped.data as { error: { code: string; message: string; details?: unknown } };
            expect(data.error.code).toBe('INVALID_IDENTIFIER');
            expect(data.error.details).toEqual({ identifier: 'abc' });
        });

        it('uses InternalError code for 500-style ServiceErrors', () => {
            const err = new ServiceError('CUSTOM', 500, 'kaboom', { reason: 'overflow' });
            const wrapped = serviceErrorToResourceError(err);

            expect(wrapped).toBeInstanceOf(ProtocolError);
            expect(wrapped.code).toBe(ProtocolErrorCode.InternalError);
            // McpError prepends "MCP error <code>:" to the constructor message; check substring.
            expect(wrapped.message).toContain('kaboom');

            const data = wrapped.data as { error: { code: string; details?: unknown } };
            expect(data.error.code).toBe('CUSTOM');
            expect(data.error.details).toEqual({ reason: 'overflow' });
        });

        it('round-trips arbitrary ServiceError subclasses into the McpError data payload', () => {
            const err = new ServiceError('CUSTOM', 418, 'I am a teapot', { teapot: true });
            const wrapped = serviceErrorToResourceError(err);

            const data = wrapped.data as { error: { code: string; message: string; details?: unknown } };
            expect(data.error.code).toBe('CUSTOM');
            expect(data.error.message).toBe('I am a teapot');
            expect(data.error.details).toEqual({ teapot: true });
        });

        it.each([
            ['UNAUTHORIZED', 401],
            ['INSUFFICIENT_SCOPE', 403],
            ['TEMPLATE_DUPLICATE', 409],
            ['VALIDATION_ERROR', 422],
        ])('maps %s (%i) to InvalidRequest instead of InternalError', (code, statusCode) => {
            const err = new ServiceError(code, statusCode, `${code} failure`, { statusCode });
            const wrapped = serviceErrorToResourceError(err);

            expect(wrapped).toBeInstanceOf(ProtocolError);
            expect(wrapped.code).toBe(ProtocolErrorCode.InvalidRequest);
            expect(wrapped.message).toContain(`${code} failure`);

            const data = wrapped.data as { error: { code: string; message: string; details?: unknown } };
            expect(data.error.code).toBe(code);
            expect(data.error.details).toEqual({ statusCode });
        });

        it('maps 502-style upstream errors to InternalError', () => {
            const err = new ServiceError('UPSTREAM_API_ERROR', 502, 'Bad gateway');
            const wrapped = serviceErrorToResourceError(err);

            expect(wrapped).toBeInstanceOf(ProtocolError);
            expect(wrapped.code).toBe(ProtocolErrorCode.InternalError);
        });
    });
});

describe('Concerto typed-context (instructions + schema resource)', () => {
    describe('SERVER_INSTRUCTIONS', () => {
        it('mentions Concerto and the schema resource URI', () => {
            expect(SERVER_INSTRUCTIONS).toMatch(/Concerto/);
            expect(SERVER_INSTRUCTIONS).toMatch(/apap:\/\/schema\/protocol\.cto/);
            expect(SERVER_INSTRUCTIONS).toMatch(/\$class/);
        });

        it('documents the outer Agreement wire format on collection resources', () => {
            expect(SERVER_INSTRUCTIONS).toContain('Agreement collection resources');
            expect(SERVER_INSTRUCTIONS).toContain('outer Agreement model');
        });
    });

    describe('PROTOCOL_CTO', () => {
        it('decodes the embedded MODEL constant to the Concerto source', () => {
            expect(PROTOCOL_CTO).toContain('namespace org.accordproject.protocol');
        });
    });
});

// SEP-2549 ("CacheableResult", MCP 2026-07-28 RC) extends MCP
// ReadResourceResult.contents[] with `ttlMs` (number, milliseconds) and
// `cacheScope` ('public' | 'private') so caching proxies can honor per-resource
// freshness without inferring from URI patterns. See:
//   https://blog.modelcontextprotocol.io/posts/2026-07-28-release-candidate
//
// These tests pin the per-resource defaults that the MCP handler spreads into
// every contents[] entry it returns. Changing a value here is a wire-format
// change visible to every MCP client, so the defaults are codified explicitly
// rather than computed from a config file.
describe('SEP-2549 cache hints exposed by the MCP handler', () => {
    it('exports a CACHE_HINTS table keyed by resource kind', () => {
        // Five resource shapes are registered in mcp.ts: the template list,
        // single templates, the agreement list, single agreements, and the
        // bundled Concerto schema resource (apap://schema/protocol.cto).
        expect(Object.keys(CACHE_HINTS).sort()).toEqual([
            'agreementItem',
            'agreementList',
            'schema',
            'templateItem',
            'templateList',
        ]);
    });

    it('uses short private cache for the template list', () => {
        // Lists turn over whenever a new template is uploaded, and the visible
        // set may vary per-tenant once auth is wired in. 60s + private keeps a
        // single client snappy without leaking other tenants' rows through a
        // shared cache.
        expect(CACHE_HINTS.templateList.ttlMs).toBe(60_000);
        expect(CACHE_HINTS.templateList.cacheScope).toBe('private');
    });

    it('uses medium public cache for a single template', () => {
        // Single-template rows are addressed by id and the underlying .cta is
        // pinned by hash, so a 5min public TTL is safe across tenants until the
        // row itself gets a hash-based URI (the larger refactor tracked
        // separately).
        expect(CACHE_HINTS.templateItem.ttlMs).toBe(300_000);
        expect(CACHE_HINTS.templateItem.cacheScope).toBe('public');
    });

    it('uses short private cache for agreement list and single agreements', () => {
        // Agreements mutate on every trigger call, so freshness matters more
        // than reuse. Private scope avoids cross-tenant leakage once auth lands.
        expect(CACHE_HINTS.agreementList.ttlMs).toBe(30_000);
        expect(CACHE_HINTS.agreementList.cacheScope).toBe('private');
        expect(CACHE_HINTS.agreementItem.ttlMs).toBe(30_000);
        expect(CACHE_HINTS.agreementItem.cacheScope).toBe('private');
    });

    it('uses long public cache for the bundled Concerto schema resource', () => {
        // The Concerto model ships with the build via the base64 MODEL constant
        // in db/schema.ts, so it is identical for every tenant and only turns
        // over on redeploy. 24h public is safe and lets caching proxies serve
        // the schema aggressively.
        expect(CACHE_HINTS.schema.ttlMs).toBe(86_400_000);
        expect(CACHE_HINTS.schema.cacheScope).toBe('public');
    });

    it('uses only the SEP-2549 cacheScope vocabulary', () => {
        // Guard against typos creeping in (e.g. "user", "shared"); the spec
        // currently defines only two values.
        for (const hint of Object.values(CACHE_HINTS)) {
            expect(['public', 'private']).toContain(hint.cacheScope);
            expect(Number.isFinite(hint.ttlMs)).toBe(true);
            expect(hint.ttlMs).toBeGreaterThan(0);
        }
    });
});

// Paged MCP resource URIs (#217): `apap://templates{?limit,offset}` and
// `apap://agreements{?limit,offset}`. `pageOpts` is the pure parser that
// converts RFC 6570 form-style variables into safe integers for the service
// layer. The service-layer clamp ([1, 100]) is already covered by
// services/templateService.test.ts and services/agreementService.test.ts;
// these tests only pin the callback-plumbing shape and the parser boundaries.
describe('pageOpts parser for paged resource URIs', () => {
    it('parses numeric limit and offset strings', () => {
        expect(pageOpts({ limit: '50', offset: '100' })).toEqual({ limit: 50, offset: 100 });
    });

    it('returns undefined for absent variables so the service default applies', () => {
        expect(pageOpts({})).toEqual({ limit: undefined, offset: undefined });
        expect(pageOpts(undefined)).toEqual({ limit: undefined, offset: undefined });
    });

    it('returns undefined for empty-string variables (?limit=&offset=)', () => {
        expect(pageOpts({ limit: '', offset: '' })).toEqual({ limit: undefined, offset: undefined });
    });

    it('returns undefined for non-numeric garbage instead of NaN', () => {
        expect(pageOpts({ limit: 'abc', offset: 'xyz' })).toEqual({ limit: undefined, offset: undefined });
    });

    it('rejects parseInt-friendly garbage that would silently truncate', () => {
        // Strict-integer regex catches values that `parseInt(v, 10)` would
        // silently truncate to a plausible-looking integer. These should hit
        // the service default rather than accept a partial parse.
        expect(pageOpts({ limit: '50abc' })).toEqual({ limit: undefined, offset: undefined });
        expect(pageOpts({ limit: '50.5' })).toEqual({ limit: undefined, offset: undefined });
        expect(pageOpts({ limit: '1e2' })).toEqual({ limit: undefined, offset: undefined });
        expect(pageOpts({ offset: ' 50 ' })).toEqual({ limit: undefined, offset: 50 });
    });

    it('passes through out-of-range values so the service layer clamps them', () => {
        // No double-clamp here. Service-layer test coverage owns the [1, 100] cap.
        expect(pageOpts({ limit: '1000', offset: '-5' })).toEqual({ limit: 1000, offset: -5 });
        expect(pageOpts({ limit: '0' })).toEqual({ limit: 0, offset: undefined });
    });

    it('picks the first element when a variable is exploded into an array', () => {
        // RFC 6570 exploded form (`{?limit*}`) would surface as an array. We
        // aren't registering exploded params, but the callback signature admits
        // string | string[], so cover the branch defensively.
        expect(pageOpts({ limit: ['50', '75'] })).toEqual({ limit: 50, offset: undefined });
    });
});

describe('getRequestId (JSON-RPC 2.0 id extractor)', () => {
    it('correctly maps the standard test matrix', () => {
        const matrix: Array<[unknown, string | number | null]> = [
            [undefined, null],
            [null, null],
            ['string body', null],
            [[1, 2], null],
            [{}, null],
            [{ id: 0 }, 0],
            [{ id: 'a' }, 'a'],
            [{ id: null }, null],
            [{ id: {} }, null],
            [{ id: true }, null],
            [{ id: NaN }, null],
        ];

        for (const [input, expected] of matrix) {
            expect(getRequestId(input)).toBe(expected);
        }
    });

    it('extracts positive numeric request IDs', () => {
        expect(getRequestId({ id: 1 })).toBe(1);
        expect(getRequestId({ id: 42 })).toBe(42);
    });

    it('preserves numeric ID 0 without treating it as falsy', () => {
        expect(getRequestId({ id: 0 })).toBe(0);
    });

    it('extracts string request IDs', () => {
        expect(getRequestId({ id: 'req-abc-123' })).toBe('req-abc-123');
        expect(getRequestId({ id: '' })).toBe('');
    });

    it('returns null when id is explicitly null', () => {
        expect(getRequestId({ id: null })).toBeNull();
    });

    it('returns null when id is missing or undefined (notification)', () => {
        expect(getRequestId({})).toBeNull();
        expect(getRequestId({ id: undefined })).toBeNull();
    });

    it('returns null when id has an invalid JSON-RPC type (boolean, object, array)', () => {
        expect(getRequestId({ id: true })).toBeNull();
        expect(getRequestId({ id: false })).toBeNull();
        expect(getRequestId({ id: {} })).toBeNull();
        expect(getRequestId({ id: [1, 2] })).toBeNull();
    });

    it('returns null when body is not an object or is empty', () => {
        expect(getRequestId(null)).toBeNull();
        expect(getRequestId(undefined)).toBeNull();
        expect(getRequestId('invalid string body')).toBeNull();
        expect(getRequestId(12345)).toBeNull();
    });
});

describe('MCP resource discovery pagination', () => {
    const staticResources = [
        { name: 'protocol-schema', uri: 'apap://schema/protocol.cto', mimeType: 'text/x-concerto' },
        { name: 'templates', uri: 'apap://templates', mimeType: 'application/json' },
        { name: 'agreements', uri: 'apap://agreements', mimeType: 'application/json' },
    ];
    let fixture: ReturnType<typeof createDiscoveryDb>;
    let client: Client;
    let transport: StreamableHTTPClientTransport;
    let listener: Server;

    async function connect(agreements: number, templates: number) {
        fixture = createDiscoveryDb(agreements, templates);
        const app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            res.locals.db = fixture.db;
            next();
        });
        app.use(mcpRouter);
        await new Promise<void>((resolve, reject) => {
            listener = app.listen(0, '127.0.0.1', resolve);
            listener.once('error', reject);
        });
        const { port } = listener.address() as AddressInfo;
        transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
        client = new Client({ name: 'discovery-test', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
        await client.connect(transport);
    }

    afterEach(async () => {
        try {
            if (transport?.sessionId) await transport.terminateSession();
        } finally {
            await client?.close();
            if (listener) await new Promise<void>(resolve => listener.close(() => resolve()));
        }
    });

    it.each([
        [0, 0, [0]],
        [1, 1, [2]],
        [100, 0, [100]],
        [101, 0, [100, 1]],
        [0, 100, [100]],
        [0, 101, [100, 1]],
        [100, 1, [101]],
        [100, 100, [200]],
        [101, 100, [200, 1]],
        [100, 101, [200, 1]],
        [101, 101, [200, 2]],
        [101, 201, [200, 101, 1]],
        [40, 60, [100]],
        [60, 60, [120]],
    ])('discovers %i agreements and %i templates across pages', async (agreementCount, templateCount, pageSizes) => {
        await connect(agreementCount, templateCount);
        const expectedAgreements = fixture.agreements.map(row => ({
            name: `agreement-${row.id}`, uri: `apap://agreements/${row.id}`, mimeType: 'application/json',
        }));
        const expectedTemplates = fixture.templates.map(row => ({
            name: `template-${row.id}`, uri: `apap://templates/${row.id}`, mimeType: 'application/json',
            ...(row.description === null ? {} : { description: row.description }),
        }));
        let cursor: string | undefined;
        const expectedWalk: typeof staticResources = [];
        for (const [index, size] of pageSizes.entries()) {
            const page = await client.request({ method: 'resources/list', params: { cursor } });
            const start = index * 100;
            const expectedPage = [
                ...(index === 0 ? staticResources : []),
                ...expectedAgreements.slice(start, start + 100),
                ...expectedTemplates.slice(start, start + 100),
            ];
            expect(page.resources).toHaveLength(size + (index === 0 ? staticResources.length : 0));
            expect(page.resources).toEqual(expectedPage);
            expectedWalk.push(...expectedPage);
            if (index < pageSizes.length - 1) {
                expect(page.nextCursor).toEqual(expect.any(String));
                expect(page.nextCursor).not.toBe(cursor);
            } else {
                expect(page.nextCursor).toBeUndefined();
            }
            cursor = page.nextCursor;
        }
        expect(expectedWalk).toHaveLength(staticResources.length + agreementCount + templateCount);
        expect((await client.listResources()).resources).toEqual(expectedWalk);
        expect(fixture.queries.mock.calls.every(([, limit]) => limit >= 1 && limit <= 101)).toBe(true);
        for (const [table, , columns] of fixture.queries.mock.calls) {
            expect(columns).toEqual(table === Agreement ? ['id'] : ['id', 'description']);
        }
    });

    it.each(['', 'bogus', 'v2:1:-', 'v1:1', 'v1:01:-', 'v1:-:-',
        'v1:-100:-', 'v1:-:0', 'v1:-:2147483648', 'v1:1:-\n'])('rejects invalid cursor %j', async (cursor) => {
        await connect(1, 1);
        await expect(client.listResources({ cursor })).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
        expect(fixture.queries).not.toHaveBeenCalled();
    });

    // SDK 2.0.0 rejects these values before dispatching to APAP's handler.
    it.each([42, null, {}])('uses the SDK error for a non-string cursor %j', async (cursor) => {
        await connect(1, 1);
        await expect(client.request({
            method: 'resources/list',
            params: { cursor: cursor as unknown as string },
        })).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
        expect(fixture.queries).not.toHaveBeenCalled();
    });

    it('reads resources beyond the first page and preserves resource templates', async () => {
        await connect(101, 101);
        const { resourceTemplates } = await client.listResourceTemplates();
        expect(resourceTemplates.map(template => template.uriTemplate)).toEqual([
            'apap://templates{?limit,offset}', 'apap://agreements{?limit,offset}',
            'apap://agreements/{agreementId}', 'apap://templates/{templateId}',
        ]);
        const uri = 'apap://agreements/101';
        const result = await client.readResource({ uri });
        expect(result.contents[0]).toMatchObject({ uri, mimeType: 'application/json' });
    });

    it('continues by ID when the cursor row is deleted and a later row is inserted', async () => {
        await connect(101, 0);
        const first = await client.request({ method: 'resources/list' });
        expect(first.nextCursor).toEqual(expect.any(String));
        fixture.agreements.splice(99, 1);
        fixture.agreements.push({
            ...fixture.agreements[0], id: 102, uri: 'urn:agreement:102', data: { value: 102 },
        });
        const second = await client.listResources({ cursor: first.nextCursor });
        expect(second.resources.map(resource => resource.uri)).toEqual(['apap://agreements/101', 'apap://agreements/102']);
        expect(second.nextCursor).toBeUndefined();
    });

    it('checks both list permissions even when a cursor skips one collection', async () => {
        await connect(101, 201);
        const first = await client.request({ method: 'resources/list' });
        const deny = (actionToDeny: string) => registerAuthorizationPolicy({
            authorize(_context, action) {
                if (action === actionToDeny) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'List denied');
            },
        });
        let restore = deny('templates:list');
        try {
            await expect(client.listResources({ cursor: first.nextCursor })).rejects.toThrow('List denied');
        } finally {
            restore();
        }
        const second = await client.listResources({ cursor: first.nextCursor });
        expect(second.nextCursor).toEqual(expect.any(String));
        restore = deny('agreements:list');
        try {
            await expect(client.listResources({ cursor: second.nextCursor })).rejects.toThrow('List denied');
        } finally {
            restore();
        }
    });

    it('converts ServiceError from authorization policy on resources/list to InvalidRequest with structured data', async () => {
        await connect(1, 1);
        const restore = registerAuthorizationPolicy({
            authorize(_context, action) {
                if (action === 'agreements:list') {
                    throw new ServiceError(
                        'INSUFFICIENT_SCOPE',
                        403,
                        'The authenticated principal is not authorized for this operation.',
                        { action, requiredScope: 'apap:agreements:read' },
                    );
                }
            },
        });
        try {
            await expect(client.listResources()).rejects.toMatchObject({
                code: ProtocolErrorCode.InvalidRequest,
                data: {
                    error: {
                        code: 'INSUFFICIENT_SCOPE',
                        details: { action: 'agreements:list', requiredScope: 'apap:agreements:read' },
                    },
                },
            });
        } finally {
            restore();
        }
    });
});

describe('parseEnvMs timeout validation', () => {
    it("throws for '0'", () => {
        expect(() => parseEnvMs('0', 1000)).toThrow();
    });

    it("throws for '-5'", () => {
        expect(() => parseEnvMs('-5', 1000)).toThrow();
    });

    it("throws for '5abc'", () => {
        expect(() => parseEnvMs('5abc', 1000)).toThrow();
    });

    it("throws for '2147483648' (above Node.js max timer value)", () => {
        expect(() => parseEnvMs('2147483648', 1000)).toThrow();
    });

    it("returns the default value for whitespace-only input '   '", () => {
        expect(parseEnvMs('   ', 1000)).toBe(1000);
    });

    it("returns 5000 for '5000'", () => {
        expect(parseEnvMs('5000', 1000)).toBe(5000);
    });
});

describe('isAllowedMcpOrigin (DNS rebinding guard)', () => {
    it('allows requests with no Origin header (non-browser MCP clients)', () => {
        expect(isAllowedMcpOrigin(undefined)).toBe(true);
    });

    it('allows local loopback origins (localhost, 127.0.0.1, [::1])', () => {
        expect(isAllowedMcpOrigin('http://localhost:5173')).toBe(true);
        expect(isAllowedMcpOrigin('https://127.0.0.1:3000')).toBe(true);
        expect(isAllowedMcpOrigin('http://[::1]:8080')).toBe(true);
    });

    it('rejects untrusted, opaque, credentialed, and non-http origins', () => {
        expect(isAllowedMcpOrigin('https://evil.com')).toBe(false);
        expect(isAllowedMcpOrigin('http://localhost.evil.com')).toBe(false);
        expect(isAllowedMcpOrigin('null')).toBe(false);
        expect(isAllowedMcpOrigin('')).toBe(false);
        expect(isAllowedMcpOrigin('   ')).toBe(false);
        expect(isAllowedMcpOrigin('ftp://localhost:21')).toBe(false);
        expect(isAllowedMcpOrigin('https://user:pass@localhost:3000')).toBe(false);
        expect(isAllowedMcpOrigin(['http://localhost:3000'])).toBe(false);
    });

    it('supports explicit MCP_ALLOWED_ORIGINS allowlist', () => {
        const allowlist = 'https://app.example.com, https://studio.example.com/path-ignored';
        expect(isAllowedMcpOrigin('https://app.example.com', allowlist)).toBe(true);
        expect(isAllowedMcpOrigin('https://studio.example.com', allowlist)).toBe(true);
        expect(isAllowedMcpOrigin('https://other.example.com', allowlist)).toBe(false);
    });
});

const modelFixtures = new Map([
    ['https://models.accordproject.org/concerto/metamodel@0.4.0.cto', 'metamodel@0.4.0.cto'],
    ['https://models.accordproject.org/markdown/commonmark@0.5.0.cto', 'commonmark@0.5.0.cto'],
    ['https://models.accordproject.org/accordproject/party@0.2.0.cto', 'party@0.2.0.cto'],
    ['https://models.accordproject.org/accordproject/contract@0.2.0.cto', '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.accordproject.contract@0.2.0.cto'],
    ['https://models.accordproject.org/accordproject/runtime@0.2.0.cto', '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.accordproject.runtime@0.2.0.cto'],
    ['https://models.accordproject.org/time@0.3.0.cto', '../archives/latedeliveryandpenalty-typescript/model/@models.accordproject.org.time@0.3.0.cto'],
]);

const fetchModel = globalThis.fetch;
beforeAll(() => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
        const url = input instanceof Request ? input.url : String(input);
        const fixture = modelFixtures.get(url);
        if (!fixture) {
            if (url.startsWith('https://models.accordproject.org/')) {
                throw new Error(`Missing local Concerto model fixture for ${url}`);
            }
            return fetchModel(input, options);
        }
        const modelPath = path.join(__dirname, '../test/mcp-models', fixture);
        return new Response(fs.readFileSync(modelPath, 'utf8'));
    });
});

afterAll(() => {
    jest.restoreAllMocks();
});

describe('MCP Handler', () => {
    let app: express.Application;
    let mockDb: ReturnType<typeof createMockDb>;
    let originalFetch: any;

    beforeAll(() => {
        originalFetch = (global as any).fetch;
    });

    afterAll(() => {
        (global as any).fetch = originalFetch;
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockDb = createMockDb();

        app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            res.locals.db = mockDb;
            next();
        });
        app.use('/', mcpRouter);
    });

    it('returns mcp-session-id header on initialization response', async () => {
        const res = await request(app)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .send({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'test', version: '1.0' }
                }
            });
        expect(res.status).toBe(200);
        expect(res.headers['mcp-session-id']).toBe('test-session-123');
    });

    describe('Streamable HTTP security and session capacity guards', () => {
        const originalAllowedOrigins = process.env.MCP_ALLOWED_ORIGINS;
        const originalMaxSessions = process.env.MCP_MAX_SESSIONS;

        beforeEach(() => {
            for (const sid of Object.keys(transports)) {
                delete transports[sid];
                delete sessionLastActivity[sid];
            }
        });

        afterEach(() => {
            if (originalAllowedOrigins === undefined) {
                delete process.env.MCP_ALLOWED_ORIGINS;
            } else {
                process.env.MCP_ALLOWED_ORIGINS = originalAllowedOrigins;
            }
            if (originalMaxSessions === undefined) {
                delete process.env.MCP_MAX_SESSIONS;
            } else {
                process.env.MCP_MAX_SESSIONS = originalMaxSessions;
            }
            for (const sid of Object.keys(transports)) {
                delete transports[sid];
                delete sessionLastActivity[sid];
            }
        });

        it('rejects untrusted Origin on POST/GET/DELETE /mcp with 403 without creating a session', async () => {
            const initRes = await request(app)
                .post('/mcp')
                .set('Origin', 'https://evil.com')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 42,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'evil', version: '1.0' } },
                });

            expect(initRes.status).toBe(403);
            expect(initRes.body).toEqual({
                jsonrpc: '2.0',
                error: { code: -32000, message: 'Forbidden: Origin not allowed' },
                id: 42,
            });
            expect(Object.keys(transports)).toHaveLength(0);

            const getRes = await request(app).get('/mcp').set('Origin', 'https://evil.com');
            expect(getRes.status).toBe(403);

            const delRes = await request(app).delete('/mcp').set('Origin', 'https://evil.com');
            expect(delRes.status).toBe(403);
        });

        it('allows configured MCP_ALLOWED_ORIGINS on POST /mcp', async () => {
            process.env.MCP_ALLOWED_ORIGINS = 'https://trusted-client.example.org';
            const res = await request(app)
                .post('/mcp')
                .set('Origin', 'https://trusted-client.example.org')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 7,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'trusted', version: '1.0' } },
                });

            expect(res.status).toBe(200);
            expect(res.headers['mcp-session-id']).toBe('test-session-123');
        });

        it('rejects new initialize requests with 503 when MCP_MAX_SESSIONS is reached', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            transports['existing-session'] = {} as any;
            sessionLastActivity['existing-session'] = Date.now();

            const res = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 99,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'burst', version: '1.0' } },
                });

            expect(res.status).toBe(503);
            expect(res.body).toEqual({
                jsonrpc: '2.0',
                error: { code: -32000, message: 'Service Unavailable: Maximum active MCP session limit reached' },
                id: 99,
            });
            expect(Object.keys(transports)).toEqual(['existing-session']);
        });

        it('reserves capacity while an initialize request is in progress', async () => {
            process.env.MCP_MAX_SESSIONS = '1';

            let signalFirstConnect!: () => void;
            const firstConnectStarted = new Promise<void>((resolve) => {
                signalFirstConnect = resolve;
            });
            let releaseFirstConnect!: () => void;
            const firstConnectGate = new Promise<void>((resolve) => {
                releaseFirstConnect = resolve;
            });
            const originalConnect = (McpServer.prototype as any).connect;
            let connectCalls = 0;
            const connectSpy = jest.spyOn(McpServer.prototype as any, 'connect').mockImplementation(async function (this: any, ...args: any[]) {
                connectCalls += 1;
                if (connectCalls === 1) {
                    signalFirstConnect();
                    await firstConnectGate;
                } else {
                    releaseFirstConnect();
                }
                return originalConnect.apply(this, args);
            });

            const initialize = () => request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 101,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'capacity-test', version: '1.0' } },
                });

            try {
                const firstRequest = initialize().then((response) => response);
                await firstConnectStarted;

                // The first request is paused before registering a transport.
                // Its reservation must still make this second request hit the cap.
                const secondResponse = await initialize();
                expect(secondResponse.status).toBe(503);

                releaseFirstConnect();
                const firstResponse = await firstRequest;
                expect(firstResponse.status).toBe(200);
                expect(firstResponse.headers['mcp-session-id']).toBe('test-session-123');
                expect(Object.keys(transports)).toHaveLength(1);
                expect(connectCalls).toBe(1);
            } finally {
                releaseFirstConnect();
                connectSpy.mockRestore();
            }
        });

        it('releases a session reservation when server connection fails', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const connectSpy = jest.spyOn(McpServer.prototype as any, 'connect').mockRejectedValueOnce(new Error('connection failed'));
            const initialize = () => request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 102,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'capacity-test', version: '1.0' } },
                });

            try {
                const failedResponse = await initialize();
                expect(failedResponse.status).toBe(500);

                connectSpy.mockRestore();
                const retryResponse = await initialize();
                expect(retryResponse.status).toBe(200);
                expect(Object.keys(transports)).toHaveLength(1);
            } finally {
                connectSpy.mockRestore();
            }
        });

        it('releases a session reservation when handleRequest resolves without initializing a session', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const initPayload = {
                jsonrpc: '2.0',
                id: 103,
                method: 'initialize',
                params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'capacity-test', version: '1.0' } },
            };

            const rejectedResponse = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json')
                .send(initPayload);
            expect(rejectedResponse.status).toBe(406);
            expect(Object.keys(transports)).toHaveLength(0);

            const retryResponse = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send(initPayload);
            expect(retryResponse.status).toBe(200);
            expect(Object.keys(transports)).toHaveLength(1);
        });

        it('evicts expired sessions before rejecting at MCP_MAX_SESSIONS', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const closeMock = jest.fn();
            transports['stale-session'] = { close: closeMock } as any;
            sessionLastActivity['stale-session'] = Date.now() - (60 * 60 * 1000); // 1 hour ago

            const res = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 100,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fresh', version: '1.0' } },
                });

            expect(closeMock).toHaveBeenCalled();
            expect(transports['stale-session']).toBeUndefined();
            expect(res.status).toBe(200);
            expect(res.headers['mcp-session-id']).toBe('test-session-123');
        });

        it('closes transport, deletes session, and strips header when handleRequest rejects after onsessioninitialized', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const initPayload = {
                jsonrpc: '2.0',
                id: 201,
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'post-init-throw', version: '1.0' } },
            };
            const closeSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
            const handleRequestSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'handleRequest')
                .mockImplementationOnce(async function (this: any) {
                    await this._webStandardTransport._onsessioninitialized('test-session-123');
                    throw new Error('post-init handleRequest failure');
                });

            try {
                const failedRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(failedRes.status).toBe(500);
                expect(failedRes.headers['mcp-session-id']).toBeUndefined();
                expect(Object.keys(transports)).toHaveLength(0);
                expect(Object.keys(sessionLastActivity)).toHaveLength(0);
                expect(closeSpy).toHaveBeenCalledTimes(1);

                const retryRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(retryRes.status).toBe(200);
                expect(retryRes.headers['mcp-session-id']).toBe('test-session-123');
                expect(Object.keys(transports)).toEqual(['test-session-123']);
            } finally {
                handleRequestSpy.mockRestore();
                closeSpy.mockRestore();
            }
        });

        it('cleans up failed session when real SDK handlePostRequest fails during priming event storage', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const initPayload = {
                jsonrpc: '2.0',
                id: 202,
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'priming-fail', version: '1.0' } },
            };
            const closeSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
            (InMemoryEventStore as unknown as jest.Mock).mockImplementationOnce(() => ({
                storeEvent: jest.fn<any>().mockRejectedValueOnce(new Error('priming storeEvent failure')),
                replayEventsAfter: jest.fn<any>().mockResolvedValue(undefined),
            }));

            try {
                const failedRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(failedRes.status).toBe(400);
                expect(Object.keys(transports)).toHaveLength(0);
                expect(Object.keys(sessionLastActivity)).toHaveLength(0);
                expect(closeSpy).toHaveBeenCalledTimes(1);

                const followUpRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .set('mcp-session-id', 'test-session-123')
                    .send({ jsonrpc: '2.0', id: 203, method: 'ping' });

                expect(followUpRes.status).toBe(404);

                const retryRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(retryRes.status).toBe(200);
                expect(retryRes.headers['mcp-session-id']).toBe('test-session-123');
                expect(Object.keys(transports)).toEqual(['test-session-123']);
            } finally {
                closeSpy.mockRestore();
            }
        });

        it('closes newly created transport when server.connect fails before initialization', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const closeSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
            const connectSpy = jest.spyOn(McpServer.prototype as any, 'connect')
                .mockRejectedValueOnce(new Error('connect failed before init'));
            const initPayload = {
                jsonrpc: '2.0',
                id: 204,
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'connect-fail', version: '1.0' } },
            };

            try {
                const failedRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(failedRes.status).toBe(500);
                expect(closeSpy).toHaveBeenCalledTimes(1);
                expect(Object.keys(transports)).toHaveLength(0);
                expect(Object.keys(sessionLastActivity)).toHaveLength(0);

                connectSpy.mockRestore();
                const retryRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(retryRes.status).toBe(200);
                expect(Object.keys(transports)).toHaveLength(1);
            } finally {
                connectSpy.mockRestore();
                closeSpy.mockRestore();
            }
        });

        it('still clears session registry when transport.close throws during failed initialization cleanup', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const initPayload = {
                jsonrpc: '2.0',
                id: 205,
                method: 'initialize',
                params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'close-throw', version: '1.0' } },
            };
            const closeSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close')
                .mockImplementationOnce(async () => {
                    throw new Error('close failed');
                });
            const handleRequestSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'handleRequest')
                .mockImplementationOnce(async function (this: any) {
                    await this._webStandardTransport._onsessioninitialized('test-session-123');
                    throw new Error('post-init failure with throwing close');
                });

            try {
                const failedRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(failedRes.status).toBe(500);
                expect(failedRes.headers['mcp-session-id']).toBeUndefined();
                expect(closeSpy).toHaveBeenCalledTimes(1);
                expect(Object.keys(transports)).toHaveLength(0);
                expect(Object.keys(sessionLastActivity)).toHaveLength(0);

                const retryRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(initPayload);

                expect(retryRes.status).toBe(200);
                expect(Object.keys(transports)).toEqual(['test-session-123']);
            } finally {
                handleRequestSpy.mockRestore();
                closeSpy.mockRestore();
            }
        });

        it('does not close or remove an existing reused session when its handleRequest rejects', async () => {
            process.env.MCP_MAX_SESSIONS = '1';
            const initRes = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 206,
                    method: 'initialize',
                    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'reused', version: '1.0' } },
                });

            expect(initRes.status).toBe(200);
            const sessionId = initRes.headers['mcp-session-id'];
            expect(sessionId).toBe('test-session-123');

            const closeSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
            const handleRequestSpy = jest.spyOn(NodeStreamableHTTPServerTransport.prototype, 'handleRequest')
                .mockRejectedValueOnce(new Error('transient follow-up error'));

            try {
                const failedRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .set('mcp-session-id', sessionId)
                    .send({ jsonrpc: '2.0', id: 207, method: 'ping' });

                expect(failedRes.status).toBe(500);
                expect(closeSpy).not.toHaveBeenCalled();
                expect(transports[sessionId]).toBeDefined();
                expect(sessionLastActivity[sessionId]).toBeDefined();

                const pingRes = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .set('mcp-session-id', sessionId)
                    .send({ jsonrpc: '2.0', id: 208, method: 'ping' });

                expect(pingRes.status).toBe(200);
            } finally {
                handleRequestSpy.mockRestore();
                closeSpy.mockRestore();
            }
        });

        it('rejects id-less initialize notifications with 400 without creating a session', async () => {
            const connectSpy = jest.spyOn(McpServer.prototype as any, 'connect');
            try {
                const res = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send({
                        jsonrpc: '2.0',
                        method: 'initialize',
                        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'notif', version: '1.0' } },
                    });

                expect(res.status).toBe(400);
                expect(res.headers['mcp-session-id']).toBeUndefined();
                expect(res.body).toEqual({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Bad Request: No valid session ID provided and not an initialize request',
                    },
                    id: null,
                });
                expect(Object.keys(transports)).toHaveLength(0);
                expect(Object.keys(sessionLastActivity)).toHaveLength(0);
                expect(connectSpy).not.toHaveBeenCalled();
            } finally {
                connectSpy.mockRestore();
            }
        });

        it.each([
            ['id: null', {
                jsonrpc: '2.0',
                id: null,
                method: 'initialize',
                params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'null-id', version: '1.0' } },
            }, null],
            ['missing jsonrpc: "2.0"', {
                id: 11,
                method: 'initialize',
                params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'no-ver', version: '1.0' } },
            }, 11],
            ['wrong jsonrpc version', {
                jsonrpc: '1.0',
                id: 12,
                method: 'initialize',
                params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'wrong-ver', version: '1.0' } },
            }, 12],
            ['batch array payload', [{
                jsonrpc: '2.0',
                id: 13,
                method: 'initialize',
                params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'batch', version: '1.0' } },
            }], null],
        ])('rejects malformed initialize payload (%s) with 400 without connecting a server', async (_label, payload, expectedId) => {
            const connectSpy = jest.spyOn(McpServer.prototype as any, 'connect');
            try {
                const res = await request(app)
                    .post('/mcp')
                    .set('Accept', 'application/json, text/event-stream')
                    .send(payload);

                expect(res.status).toBe(400);
                expect(res.headers['mcp-session-id']).toBeUndefined();
                expect(res.body).toEqual({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Bad Request: No valid session ID provided and not an initialize request',
                    },
                    id: expectedId,
                });
                expect(Object.keys(transports)).toHaveLength(0);
                expect(connectSpy).not.toHaveBeenCalled();
            } finally {
                connectSpy.mockRestore();
            }
        });

        it.each([0, 'init-str-1'])('accepts valid initialize requests with id %p', async (requestId) => {
            const res = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: requestId,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'valid', version: '1.0' } },
                });

            expect(res.status).toBe(200);
            expect(res.headers['mcp-session-id']).toBe('test-session-123');
            expect(Object.keys(transports)).toEqual(['test-session-123']);
        });
    });

    // =========================================================================
    // HTTP Boundaries — /mcp POST & GET
    // =========================================================================
    describe('HTTP Transport Boundaries', () => {

        it('follows a discovery cursor over an initialized HTTP session and closes the session', async () => {
            const fixture = createDiscoveryDb(101, 101);
            const discoveryApp = express();
            discoveryApp.use(express.json());
            discoveryApp.use((_req, res, next) => {
                res.locals.db = fixture.db;
                next();
            });
            discoveryApp.use(mcpRouter);
            const accept = 'application/json, text/event-stream';
            const init = await request(discoveryApp).post('/mcp').set('Accept', accept).send({
                jsonrpc: '2.0', id: 1, method: 'initialize',
                params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
            }).expect(200);
            const sessionId = init.headers['mcp-session-id'];
            expect(sessionId).toBeDefined();
            const post = (body: object) => request(discoveryApp).post('/mcp')
                .set('Accept', accept).set('mcp-session-id', sessionId).send({ jsonrpc: '2.0', ...body });
            async function list(id: number, cursor?: string) {
                const response = await post({ id, method: 'resources/list', params: { cursor } }).expect(200);
                const data = response.text.split(/\r?\n/).find(line => line.startsWith('data:'));
                return (data ? JSON.parse(data.slice(5)) : response.body).result;
            }
            try {
                await post({ method: 'notifications/initialized' }).expect(202);
                const first = await list(2);
                // Inspect the wire response because SDK decoding can discard extra fields.
                expect(first.resources).toHaveLength(203);
                expect(first.resources[3]).toStrictEqual({
                    name: 'agreement-1', uri: 'apap://agreements/1', mimeType: 'application/json',
                });
                expect(first.resources[103]).toStrictEqual({
                    name: 'template-1', uri: 'apap://templates/1', mimeType: 'application/json',
                    description: 'A template description',
                });
                expect(first.resources[104]).toStrictEqual({
                    name: 'template-2', uri: 'apap://templates/2', mimeType: 'application/json',
                });
                expect(first.nextCursor).toEqual(expect.any(String));
                const second = await list(3, first.nextCursor);
                expect(second.resources).toStrictEqual([
                    { name: 'agreement-101', uri: 'apap://agreements/101', mimeType: 'application/json' },
                    {
                        name: 'template-101', uri: 'apap://templates/101', mimeType: 'application/json',
                        description: 'A template description',
                    },
                ]);
                expect(second.nextCursor).toBeUndefined();
                await request(discoveryApp).delete('/mcp').set('mcp-session-id', sessionId).expect(200);
                expect(transports[sessionId]).toBeUndefined();
                expect(sessionLastActivity[sessionId]).toBeUndefined();
            } finally {
                await transports[sessionId]?.close();
            }
        });

        it('POST /mcp returns 404 when session ID is unknown or expired and preserves request id', async () => {
            const response = await request(app)
                .post('/mcp')
                .set('mcp-session-id', 'unknown-session-999')
                .send({ jsonrpc: '2.0', method: 'tools/list', id: 42 })
                .expect(404);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Session not found or expired',
                },
                id: 42,
            });
        });

        it.each(['toString', 'constructor', '__proto__'])(
            'POST /mcp returns 404 for Object.prototype key %s as mcp-session-id',
            async (sessionId) => {
                const response = await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .send({ jsonrpc: '2.0', method: 'tools/list', id: 43 })
                    .expect(404);

                expect(response.body).toEqual({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Session not found or expired',
                    },
                    id: 43,
                });
                expect(transports[sessionId]).toBeUndefined();
                expect(sessionLastActivity[sessionId]).toBeUndefined();
                expect(Object.getPrototypeOf(transports)).toBeNull();
                expect(Object.getPrototypeOf(sessionLastActivity)).toBeNull();
            },
        );

        it('DELETE /mcp returns 404 when session ID is unknown or expired', async () => {
            const response = await request(app)
                .delete('/mcp')
                .set('mcp-session-id', 'unknown-session-delete')
                .expect(404);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Session not found or expired',
                },
                id: null,
            });
        });

        it('GET /mcp returns 404 when session ID is unknown or expired', async () => {
            const response = await request(app)
                .get('/mcp')
                .set('mcp-session-id', 'unknown-session-get')
                .expect(404);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Session not found or expired',
                },
                id: null,
            });
        });

        describe('expired idle session enforcement', () => {
            let dateNowSpy: { mockRestore: () => void } | undefined;
            let consoleErrorSpy: { mockRestore: () => void } | undefined;

            afterEach(() => {
                dateNowSpy?.mockRestore();
                dateNowSpy = undefined;
                consoleErrorSpy?.mockRestore();
                consoleErrorSpy = undefined;
                for (const key of Object.keys(transports)) {
                    delete transports[key];
                }
                for (const key of Object.keys(sessionLastActivity)) {
                    delete sessionLastActivity[key];
                }
            });

            it('POST /mcp evicts an expired idle session and returns 404 without refreshing it', async () => {
                const now = 1_700_000_000_000;
                dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);

                const sessionId = 'expired-post-session';
                const closeMock = jest.fn();
                const handleRequestMock = jest.fn(async (_req: any, res: any) => {
                    res.status(200).json({ reused: true });
                });
                transports[sessionId] = { close: closeMock, handleRequest: handleRequestMock } as any;
                sessionLastActivity[sessionId] = now - (30 * 60 * 1000 + 1);

                const response = await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .send({ jsonrpc: '2.0', method: 'tools/list', id: 99 })
                    .expect(404);

                expect(response.body).toEqual({
                    jsonrpc: '2.0',
                    error: {
                        code: -32000,
                        message: 'Session not found or expired',
                    },
                    id: 99,
                });
                expect(closeMock).toHaveBeenCalledTimes(1);
                expect(handleRequestMock).not.toHaveBeenCalled();
                expect(transports[sessionId]).toBeUndefined();
                expect(sessionLastActivity[sessionId]).toBeUndefined();
            });

            it.each(['get', 'delete'] as const)(
                '%s /mcp evicts an expired idle session and returns 404',
                async (method) => {
                    const now = 1_700_000_000_000;
                    dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);

                    const sessionId = `expired-${method}-session`;
                    const closeMock = jest.fn();
                    const handleRequestMock = jest.fn(async (_req: any, res: any) => {
                        res.status(200).json({ reused: true });
                    });
                    transports[sessionId] = { close: closeMock, handleRequest: handleRequestMock } as any;
                    sessionLastActivity[sessionId] = now - (30 * 60 * 1000 + 1);

                    const response = await request(app)[method]('/mcp')
                        .set('mcp-session-id', sessionId)
                        .expect(404);

                    expect(response.body).toEqual({
                        jsonrpc: '2.0',
                        error: {
                            code: -32000,
                            message: 'Session not found or expired',
                        },
                        id: null,
                    });
                    expect(closeMock).toHaveBeenCalledTimes(1);
                    expect(handleRequestMock).not.toHaveBeenCalled();
                    expect(transports[sessionId]).toBeUndefined();
                    expect(sessionLastActivity[sessionId]).toBeUndefined();
                },
            );

            it('still returns 404 and clears maps when closing an expired session throws', async () => {
                const now = 1_700_000_000_000;
                dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
                consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

                const sessionId = 'expired-throwing-session';
                const closeMock = jest.fn(() => { throw new Error('close boom'); });
                const handleRequestMock = jest.fn(async (_req: any, res: any) => {
                    res.status(200).json({ reused: true });
                });
                transports[sessionId] = { close: closeMock, handleRequest: handleRequestMock } as any;
                sessionLastActivity[sessionId] = now - (30 * 60 * 1000 + 1);

                const response = await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .send({ jsonrpc: '2.0', method: 'tools/list', id: 101 })
                    .expect(404);

                expect(response.body.id).toBe(101);
                expect(closeMock).toHaveBeenCalledTimes(1);
                expect(handleRequestMock).not.toHaveBeenCalled();
                expect(transports[sessionId]).toBeUndefined();
                expect(sessionLastActivity[sessionId]).toBeUndefined();
            });

            it('allows a session at the exact SESSION_TIMEOUT_MS boundary and refreshes activity', async () => {
                const now = 1_700_000_000_000;
                dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);

                const sessionId = 'boundary-session';
                const closeMock = jest.fn();
                const handleRequestMock = jest.fn(async (_req: any, res: any) => {
                    res.status(200).json({ ok: true });
                });
                transports[sessionId] = { close: closeMock, handleRequest: handleRequestMock } as any;
                sessionLastActivity[sessionId] = now - 30 * 60 * 1000;

                await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .send({ jsonrpc: '2.0', method: 'tools/list', id: 100 })
                    .expect(200);

                expect(closeMock).not.toHaveBeenCalled();
                expect(handleRequestMock).toHaveBeenCalledTimes(1);
                expect(transports[sessionId]).toBeDefined();
                expect(sessionLastActivity[sessionId]).toBe(now);
            });
        });

        it('POST /mcp returns 400 when no session ID and preserves numeric ID', async () => {
            const response = await request(app)
                .post('/mcp')
                .send({ jsonrpc: '2.0', method: 'tools/list', id: 1 })
                .expect(400);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided and not an initialize request',
                },
                id: 1,
            });
        });

        it('POST /mcp preserves string ID on 400 Bad Request', async () => {
            const response = await request(app)
                .post('/mcp')
                .send({ jsonrpc: '2.0', method: 'tools/list', id: 'client-req-99' })
                .expect(400);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided and not an initialize request',
                },
                id: 'client-req-99',
            });
        });

        it('POST /mcp preserves numeric ID 0 on 400 Bad Request', async () => {
            const response = await request(app)
                .post('/mcp')
                .send({ jsonrpc: '2.0', method: 'tools/list', id: 0 })
                .expect(400);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided and not an initialize request',
                },
                id: 0,
            });
        });

        it('POST /mcp returns id: null when notification has no id on 400 Bad Request', async () => {
            const response = await request(app)
                .post('/mcp')
                .send({ jsonrpc: '2.0', method: 'notifications/test' })
                .expect(400);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided and not an initialize request',
                },
                id: null,
            });
        });

        it('POST /mcp returns id: null when request body is not an object on 400 Bad Request', async () => {
            const response = await request(app)
                .post('/mcp')
                .send('not-a-json-object')
                .set('Content-Type', 'text/plain')
                .expect(400);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Bad Request: No valid session ID provided and not an initialize request',
                },
                id: null,
            });
        });

        it('POST /mcp preserves request id on 500 internal server error', async () => {
            const errApp = express();
            errApp.use(express.json());
            errApp.use((req, res, next) => {
                Object.defineProperty(res.locals, 'policyContext', {
                    get() {
                        throw new Error('Simulated internal handler exception');
                    }
                });
                next();
            });
            errApp.use('/', mcpRouter);

            const response = await request(errApp)
                .post('/mcp')
                .send({
                    jsonrpc: '2.0',
                    id: 'crash-req-42',
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-03-26',
                        capabilities: {},
                        clientInfo: { name: 'test', version: '1.0' }
                    }
                })
                .expect(500);

            expect(response.body).toEqual({
                jsonrpc: '2.0',
                error: {
                    code: -32603,
                    message: 'Internal server error',
                },
                id: 'crash-req-42',
            });
        });

        it('POST /mcp returns id: null on 500 when request body has no id', async () => {
            const sid = 'err-session-no-id';
            transports[sid] = {
                handleRequest: jest.fn(async () => {
                    throw new Error('Simulated internal handler exception');
                }),
            } as any;
            sessionLastActivity[sid] = Date.now();

            try {
                const response = await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sid)
                    .send({
                        jsonrpc: '2.0',
                        method: 'notifications/initialized',
                    })
                    .expect(500);

                expect(response.body).toEqual({
                    jsonrpc: '2.0',
                    error: {
                        code: -32603,
                        message: 'Internal server error',
                    },
                    id: null,
                });
            } finally {
                delete transports[sid];
                delete sessionLastActivity[sid];
            }
        });

        it('completes initialize handshake and reads schema and template resources with valid mcp-session-id', async () => {
            const template: Record<string, any> = {
                id: 10,
                uri: 'test://template/10',
                author: 'Test Author',
                version: '1.0.0',
                license: 'Apache-2.0',
                metadata: {
                    $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
                    runtime: 'node',
                    template: 'test',
                    cicero: '0.22.0',
                },
                templateModel: {
                    $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
                    typeName: 'org.accordproject.test.TestModel',
                },
                text: {
                    $class: 'org.accordproject.protocol@1.0.0.Text',
                    templateText: 'Contract text',
                },
                logo: null,
                sampleRequest: { sample: 'value' },
            };
            mockDb._setReturn([template]);

            const initRes = await request(app)
                .post('/mcp')
                .set('Accept', 'application/json, text/event-stream')
                .send({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-03-26',
                        capabilities: {},
                        clientInfo: { name: 'test-client', version: '1.0' }
                    }
                })
                .expect(200);

            const sessionId = initRes.headers['mcp-session-id'];
            expect(sessionId).toBeDefined();

            try {
                await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .set('Accept', 'application/json, text/event-stream')
                    .send({
                        jsonrpc: '2.0',
                        method: 'notifications/initialized'
                    })
                    .expect(202);

                const schemaRes = await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .set('Accept', 'application/json, text/event-stream')
                    .send({
                        jsonrpc: '2.0',
                        id: 2,
                        method: 'resources/read',
                        params: {
                            uri: 'apap://schema/protocol.cto'
                        }
                    })
                    .expect(200);

                // Streamable HTTP transport returns SSE or JSON text.
                const schemaDataLine = schemaRes.text.split(/\r?\n/).find((line) => line.startsWith('data: '));
                expect(schemaDataLine).toBeDefined();
                const schemaMessage = JSON.parse(schemaDataLine!.slice('data: '.length));
                expect(schemaMessage.result.contents[0]).toEqual(expect.objectContaining({
                    uri: 'apap://schema/protocol.cto',
                    mimeType: 'text/x-concerto',
                }));

                const templateRes = await request(app)
                    .post('/mcp')
                    .set('mcp-session-id', sessionId)
                    .set('Accept', 'application/json, text/event-stream')
                    .send({
                        jsonrpc: '2.0',
                        id: 3,
                        method: 'resources/read',
                        params: { uri: 'apap://templates/10' }
                    })
                    .expect(200);

                const templateDataLine = templateRes.text.split(/\r?\n/).find((line) => line.startsWith('data: '));
                expect(templateDataLine).toBeDefined();
                const templateMessage = JSON.parse(templateDataLine!.slice('data: '.length));
                const contents = templateMessage.result.contents[0];
                expect(contents).toEqual(expect.objectContaining({
                    uri: 'apap://templates/10',
                    mimeType: 'application/json',
                }));

                const payload = JSON.parse(contents.text);
                expect(payload.$class).toBe('org.accordproject.protocol@1.0.0.Template');
                expect(payload.$identifier).toBe(template.uri);
                expect(payload.uri).toBe(template.uri);
                expect(payload.id).toBeUndefined();
                expect(contents.text).toBe(JSON.stringify(templateToConcerto(template as any)));
            } finally {
                if (sessionId) {
                    await transports[sessionId]?.close();
                }
            }
        });

        // SSE transport dropped in SDK 2.0. `GET /sse` and `POST /messages`
        // routes no longer exist; former SSE tests removed as part of #221.
    });

    // =========================================================================
    // MCP Server Internal Logic using InMemoryTransport
    // =========================================================================
    describe('MCP Server Internal Logic', () => {
        let client: Client;
        let serverTransport: InMemoryTransport;
        let clientTransport: InMemoryTransport;

        beforeEach(async () => {
            // Setup in-memory transports
            const transports = InMemoryTransport.createLinkedPair();
            clientTransport = transports[0];
            serverTransport = transports[1];

            // Instantiate and connect server
            const mcpServer = getServer(createLegacyPolicyContext(mockDb));
            await mcpServer.connect(serverTransport);

            // Connect client
            client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
            await client.connect(clientTransport);
        });

        afterEach(async () => {
            await client.close();
        });

        it('lists all registered tools', async () => {
            const result = await client.listTools();
            const toolNames = result.tools.map(t => t.name);

            expect(toolNames).toContain('convert-agreement-to-format');
            expect(toolNames).toContain('trigger-agreement');
            expect(toolNames).toContain('getTemplate');
            expect(toolNames).toContain('getAgreement');
            expect(toolNames).toContain('create-template');
        });

        it('advertises read-only and idempotent annotations on read-only tools', async () => {
            const result = await client.listTools();
            const expectedAnnotations = {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            };

            for (const name of ['convert-agreement-to-format', 'getTemplate', 'getAgreement']) {
                const tool = result.tools.find(t => t.name === name);
                expect(tool?.annotations).toEqual(expectedAnnotations);
            }
        });

        it('advertises non-read-only, non-idempotent annotations on trigger-agreement', async () => {
            const result = await client.listTools();
            const tool = result.tools.find(t => t.name === 'trigger-agreement');
            expect(tool?.annotations).toEqual({
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            });
        });

        it('lists all registered resources', async () => {
            mockDb._setReturn([]);
            const result = await client.listResources();
            expect(result.resources).toBeDefined();
            expect(Array.isArray(result.resources)).toBe(true);
        });

        it('executes getTemplate tool correctly', async () => {
            const mockTemplate = { id: 1, uri: 'test://template/1', author: 'Test Author' };
            mockDb._setReturn([mockTemplate]);

            const result = await client.callTool({
                name: 'getTemplate',
                arguments: { templateId: '1' }
            });

            const content = result.content as any[];
            expect(content[0].type).toBe('text');
            const parsed = JSON.parse(content[0].text as string);
            expect(parsed.uri).toBe('test://template/1');
            expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Template');
            expect(parsed.$identifier).toBe('test://template/1');
        });

        it('executes getAgreement tool correctly', async () => {
            const mockAgreement = { id: 2, uri: 'test://agreement/2', agreementStatus: 'active', data: { foo: 'bar' } };
            mockDb._setReturn([mockAgreement]);

            const result = await client.callTool({
                name: 'getAgreement',
                arguments: { agreementId: '2' }
            });

            const content = result.content as any[];
            expect(content[0].type).toBe('text');
            const parsed = JSON.parse(content[0].text as string);
            expect(parsed.uri).toBe('test://agreement/2');
            expect(parsed.agreementStatus).toBe('active');
            expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
            expect(parsed.$identifier).toBe('test://agreement/2');
        });

        describe('trigger-agreement tool execution', () => {
            const mockAgreementData = {
                id: 1,
                uri: 'test://agreement/1',
                data: {
                    $class: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    clauseId: 'latedelivery-1',
                    forceMajeure: false,
                    penaltyDuration: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 9, unit: 'days' },
                    penaltyPercentage: 7.0,
                    capPercentage: 2.0,
                    termination: { $class: 'org.accordproject.time@0.3.0.Duration', amount: 2, unit: 'weeks' },
                    fractionalPart: 'days',
                    $identifier: 'c88e5ed7-c3e0-4249-a99c-ce9278684ac8'
                },
                template: 'resource:org.accordproject.protocol@1.0.0.Template#test%3A%2F%2Ftemplate%2Flatedelivery',
                templateHash: null as string | null,
                state: null as any,
                agreementStatus: 'active' as const,
                agreementParties: [] as any[],
                signatures: [] as any[],
                historyEntries: [] as any[],
                attachments: [] as any[],
                references: [] as string[],
                metadata: {} as any
            };

            const mockTemplateData = {
                id: 1,
                uri: 'test://template/latedelivery',
                author: 'Accord Project',
                displayName: 'Late Delivery Template',
                version: '1.0.0',
                description: 'A template for late delivery penalties',
                license: 'Apache-2.0',
                keywords: ['penalty', 'delivery'],
                metadata: {
                    runtime: 'typescript',
                    template: 'clause',
                    cicero: '^2.0.0'
                },
                logo: null as any,
                templateModel: {
                    typeName: 'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [] as any[]
                    }
                },
                text: {
                    templateText: 'Late Delivery and Penalty template text'
                },
                logic: {
                    codes: [] as any[]
                },
                sampleRequest: null as any
            };

            const validPayload = JSON.stringify({
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2024-01-01T00:00:00Z',
                deliveredAt: '2024-01-15T00:00:00Z',
                goodsValue: 1000
            });

            let realApTemplate: ApTemplate;

            beforeAll(async () => {
                realApTemplate = await createLateDeliveryTemplate();
            });

            it('executes trigger-agreement with real template-engine and persists state', async () => {
                mockDb.limit
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]))
                    .mockImplementationOnce(() => Promise.resolve([mockTemplateData]))
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]));
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValueOnce(realApTemplate);

                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: validPayload }
                });

                expect(result.isError).toBeFalsy();
                const content = result.content as any[];
                expect(content[0].type).toBe('text');

                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.result).toBeDefined();
                expect(parsed.result.$class).toBe(
                    'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyResponse'
                );
                expect(parsed.result.penalty).toBe(20);
                expect(parsed.result.buyerMayTerminate).toBe(false);
                expect(parsed.state).toBeDefined();
                expect(parsed.state.count).toBe(1);

                // Verify state persistence was dispatched to DB
                expect(mockDb.update).toHaveBeenCalled();
                expect(mockDb.set).toHaveBeenCalledWith(
                    expect.objectContaining({
                        state: expect.objectContaining({ count: 1 })
                    })
                );
            });

            it('preserves existing agreement state on sequential triggers', async () => {
                // First trigger initializes state (count = 1)
                mockDb.limit
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]))
                    .mockImplementationOnce(() => Promise.resolve([mockTemplateData]))
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]));
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValueOnce(realApTemplate);

                const firstResult = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: validPayload }
                });
                expect(firstResult.isError).toBeFalsy();
                const firstContent = firstResult.content as any[];
                const firstParsed = JSON.parse(firstContent[0].text as string);
                expect(firstParsed.state.count).toBe(1);

                // Second trigger with state persisted from the first trigger (count = 2)
                mockDb.limit
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData, state: firstParsed.state }]))
                    .mockImplementationOnce(() => Promise.resolve([mockTemplateData]))
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData, state: firstParsed.state }]));
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValueOnce(realApTemplate);

                const secondResult = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: validPayload }
                });

                expect(secondResult.isError).toBeFalsy();
                const secondContent = secondResult.content as any[];
                const secondParsed = JSON.parse(secondContent[0].text as string);
                expect(secondParsed.state.count).toBe(2);
                expect(secondParsed.result.penalty).toBe(20);
                expect(mockDb.set).toHaveBeenCalledWith(
                    expect.objectContaining({
                        state: expect.objectContaining({ count: 2 })
                    })
                );
            });

            it('returns isError when payload is not valid JSON', async () => {
                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: 'invalid-json' }
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                expect(content[0].text).toContain('Payload must be valid JSON');
            });

            it('executes trigger-agreement when payload is passed as a JSON object', async () => {
                mockDb.limit
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]))
                    .mockImplementationOnce(() => Promise.resolve([mockTemplateData]))
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]));
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValueOnce(realApTemplate);

                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: JSON.parse(validPayload) }
                });

                expect(result.isError).toBeFalsy();
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.result.penalty).toBe(20);
                expect(parsed.state.count).toBe(1);
            });

            it('returns isError when JSON-parsed payload is not an object', async () => {
                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: '[1, 2]' }
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                expect(content[0].text).toContain('Payload must be a JSON object');
            });

            it('returns isError when request payload is missing $class discriminator', async () => {
                mockDb.limit
                    .mockImplementationOnce(() => Promise.resolve([{ ...mockAgreementData }]))
                    .mockImplementationOnce(() => Promise.resolve([mockTemplateData]));
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValueOnce(realApTemplate);

                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '1', payload: JSON.stringify({ goodsValue: 1000 }) }
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                expect(content[0].text).toContain('Request payload must include a $class discriminator');
            });

            it('returns isError when agreementId does not exist', async () => {
                mockDb.limit.mockImplementationOnce(() => Promise.resolve([]));

                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: '999', payload: validPayload }
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                expect(content[0].text).toContain('Agreement not found: 999');
            });

            it('returns isError when agreementId is non-numeric', async () => {
                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId: 'not-a-number', payload: validPayload }
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text);
                expect(parsed.error.code).toBe('INVALID_IDENTIFIER');
                expect(parsed.error.details).toEqual({ identifier: 'not-a-number' });
                expect(mockDb.select).not.toHaveBeenCalled();
            });
        });

        describe('create-template tool', () => {
            function buildTestArchive(): Buffer {
                const templatePath = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
                const zip = new AdmZip();
                const packageJson = JSON.parse(fs.readFileSync(path.join(templatePath, 'package.json'), 'utf8'));
                zip.addFile('package.json', Buffer.from(JSON.stringify(packageJson), 'utf8'));
                const grammarText = fs.readFileSync(path.join(templatePath, 'text/grammar.tem.md'), 'utf8');
                zip.addFile('text/grammar.tem.md', Buffer.from(grammarText, 'utf8'));
                fs.readdirSync(path.join(templatePath, 'model')).forEach((file) => {
                    const modelContent = fs.readFileSync(path.join(templatePath, 'model', file), 'utf8');
                    zip.addFile(`model/${file}`, Buffer.from(modelContent, 'utf8'));
                });
                const logicPath = path.join(templatePath, 'logic');
                if (fs.existsSync(logicPath)) {
                    fs.readdirSync(logicPath).filter((f) => f.endsWith('.ts') || f.endsWith('.js')).forEach((file) => {
                        const logicContent = fs.readFileSync(path.join(logicPath, file), 'utf8');
                        zip.addFile(`logic/${file}`, Buffer.from(logicContent, 'utf8'));
                    });
                }
                return zip.toBuffer();
            }

            const validTemplate = {
                uri: 'https://templates.accordproject.org/validtemplate@1.0.0.cta',
                author: 'Accord Project',
                version: '1.0.0',
                description: 'Valid test template',
                license: 'Apache-2.0',
                displayName: 'Valid Template',
                metadata: {
                    runtime: 'typescript',
                    template: 'clause',
                    cicero: '^2.0.0',
                },
                templateModel: {
                    typeName: 'org.accordproject.test.Clause',
                    model: {
                        $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                        ctoFiles: [{ filename: 'model.cto', contents: 'namespace org.accordproject.test' }]
                    }
                },
                text: { templateText: 'Hello world' },
                logic: { codes: [] as any[] }
            };

            it('rejects call when neither archive nor template is provided', async () => {
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: {}
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('INVALID_PAYLOAD');
            });

            it('rejects call when template string is invalid JSON', async () => {
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { template: '{not_json' }
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('INVALID_PAYLOAD');
            });

            it('rejects call when template is not an object', async () => {
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { template: '123' }
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('INVALID_PAYLOAD');
            });

            it('rejects call when archive is an empty string', async () => {
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { archive: '' }
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('INVALID_PAYLOAD');
            });

            it('rejects call when archive contains corrupt bytes', async () => {
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { archive: Buffer.from('invalid-zip-bytes').toString('base64') }
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('INVALID_PAYLOAD');
            });

            it('rejects call when template fails Zod schema validation', async () => {
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: {
                        template: {
                            uri: 12345 // invalid uri type
                        }
                    }
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('INVALID_PAYLOAD');
            });

            it('rejects call when template passes Zod but fails Concerto validation with VALIDATION_ERROR', async () => {
                const invalidConcertoTemplate = {
                    ...validTemplate,
                    metadata: {}, // missing required Concerto field `runtime`
                };
                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { template: invalidConcertoTemplate }
                });
                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('VALIDATION_ERROR');
            });

            it('executes create-template successfully with valid template object', async () => {
                mockDb.returning = jest.fn(() => Promise.resolve([{ id: 202, ...validTemplate }]));

                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { template: validTemplate }
                });

                expect(result.isError).toBeFalsy();
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Template');
                expect(parsed.uri).toBe(validTemplate.uri);
                expect(parsed.$identifier).toBe(validTemplate.uri);
            });

            it('executes create-template successfully with valid template JSON string', async () => {
                const stringTemplate = {
                    ...validTemplate,
                    uri: 'https://templates.accordproject.org/validstring@1.0.0.cta',
                };
                mockDb.returning = jest.fn(() => Promise.resolve([{ id: 203, ...stringTemplate }]));

                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { template: JSON.stringify(stringTemplate) }
                });

                expect(result.isError).toBeFalsy();
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Template');
                expect(parsed.uri).toBe(stringTemplate.uri);
            });

            it('executes create-template successfully with base64 archive', async () => {
                const archiveBuffer = buildTestArchive();
                const base64Archive = archiveBuffer.toString('base64');

                mockDb._setReturn([]); // no existing row with hash
                let insertedValues: any;
                mockDb.values = jest.fn((v: any) => { insertedValues = v; return mockDb; });
                mockDb.returning = jest.fn(() => Promise.resolve([{ id: 101, ...insertedValues }]));

                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { archive: base64Archive }
                });

                expect(result.isError).toBeFalsy();
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Template');
                expect(parsed.uri).toBeDefined();
                expect(parsed.$identifier).toBe(parsed.uri);
            });

            it('returns TEMPLATE_DUPLICATE when database unique constraint fails', async () => {
                mockDb.returning = jest.fn(() => Promise.reject(Object.assign(new Error('duplicate'), { code: '23505' })));

                const result = await client.callTool({
                    name: 'create-template',
                    arguments: { template: validTemplate }
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text as string);
                expect(parsed.error.code).toBe('TEMPLATE_DUPLICATE');
            });
        });

        describe('identifier validation guards (tools and resources)', () => {
            const invalidIds = ['abc', '1abc', 'true', '0', '-1', '2147483648', '99999999999', 'ap:x\u0000y'];

            it.each(invalidIds)('getTemplate tool rejects invalid identifier %j with INVALID_IDENTIFIER', async (templateId) => {
                const result = await client.callTool({
                    name: 'getTemplate',
                    arguments: { templateId },
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text);
                expect(parsed.error.code).toBe('INVALID_IDENTIFIER');
                expect(parsed.error.message).toContain('Invalid Template identifier: expected an integer from 1 to 2147483647');
                expect(parsed.error.details).toEqual({ identifier: templateId });
                expect(mockDb.select).not.toHaveBeenCalled();
            });

            it.each(invalidIds)('getAgreement tool rejects invalid identifier %j with INVALID_IDENTIFIER', async (agreementId) => {
                const result = await client.callTool({
                    name: 'getAgreement',
                    arguments: { agreementId },
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                expect(content[0].type).toBe('text');
                const parsed = JSON.parse(content[0].text);
                expect(parsed.error.code).toBe('INVALID_IDENTIFIER');
                expect(parsed.error.message).toContain('Invalid Agreement identifier: expected an integer from 1 to 2147483647');
                expect(parsed.error.details).toEqual({ identifier: agreementId });
                expect(mockDb.select).not.toHaveBeenCalled();
            });

            it.each(invalidIds)('convert-agreement-to-format tool rejects invalid identifier %j with INVALID_IDENTIFIER', async (agreementId) => {
                const result = await client.callTool({
                    name: 'convert-agreement-to-format',
                    arguments: { agreementId, format: 'html' },
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text);
                expect(parsed.error.code).toBe('INVALID_IDENTIFIER');
                expect(parsed.error.details).toEqual({ identifier: agreementId });
                expect(mockDb.select).not.toHaveBeenCalled();
            });

            it.each(invalidIds)('trigger-agreement tool rejects invalid identifier %j with INVALID_IDENTIFIER', async (agreementId) => {
                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: { agreementId, payload: '{}' },
                });

                expect(result.isError).toBe(true);
                const content = result.content as any[];
                const parsed = JSON.parse(content[0].text);
                expect(parsed.error.code).toBe('INVALID_IDENTIFIER');
                expect(parsed.error.details).toEqual({ identifier: agreementId });
                expect(mockDb.select).not.toHaveBeenCalled();
            });

            it.each(invalidIds)('apap://agreements/:id resource rejects invalid identifier %j with InvalidParams', async (agreementId) => {
                const promise = client.readResource({ uri: `apap://agreements/${agreementId}` });
                await expect(promise).rejects.toMatchObject({
                    code: ProtocolErrorCode.InvalidParams,
                });
                try {
                    await client.readResource({ uri: `apap://agreements/${agreementId}` });
                } catch (err: any) {
                    expect(err.data?.error?.code).toBe('INVALID_IDENTIFIER');
                    expect(err.data?.error?.details?.identifier).toBe(agreementId);
                }
                expect(mockDb.select).not.toHaveBeenCalled();
            });

            it.each(invalidIds)('apap://templates/:id resource rejects invalid identifier %j with InvalidParams', async (templateId) => {
                const promise = client.readResource({ uri: `apap://templates/${templateId}` });
                await expect(promise).rejects.toMatchObject({
                    code: ProtocolErrorCode.InvalidParams,
                });
                try {
                    await client.readResource({ uri: `apap://templates/${templateId}` });
                } catch (err: any) {
                    expect(err.data?.error?.code).toBe('INVALID_IDENTIFIER');
                    expect(err.data?.error?.details?.identifier).toBe(templateId);
                }
                expect(mockDb.select).not.toHaveBeenCalled();
            });
        });

        // =====================================================================
        // Paged resource URIs — apap://templates{?limit,offset} (#217)
        // =====================================================================
        //
        // These tests pin the SDK dispatch shape: an exact-string static URI
        // hits the bare-URI callback (backwards compat with clients that don't
        // know about the paging surface); a URI with both `?limit=X&offset=Y`
        // hits the ResourceTemplate callback with the values threaded through
        // to the service.
        //
        // Service-layer clamping ([1, 100]) is verified in the service test
        // files; here we only verify what the mockDb chain was asked for, so
        // the assertion is `db.limit` / `db.offset` were called with the right
        // integers.
        describe('paged resource URIs (#217)', () => {
            const templateRow = { id: 1, uri: 'test://template/1', author: 'A' };
            const agreementRow = { id: 2, uri: 'test://agreement/2', template: 'test://template/1', agreementStatus: 'active', data: { foo: 'bar' } };

            it('apap://templates?limit=50&offset=100 threads paging into the service', async () => {
                mockDb._setReturn([templateRow]);
                const result = await client.readResource({ uri: 'apap://templates?limit=50&offset=100' });

                expect(mockDb.offset).toHaveBeenCalledWith(100);
                expect(result.contents).toHaveLength(1);
                expect((result.contents[0] as any).uri).toBe('apap://templates/1');

                const parsed = JSON.parse((result.contents[0] as any).text);
                expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Template');
                expect(parsed.$identifier).toBe('test://template/1');
            });

            // Regression guard for the stable-ordering fix Niall asked for in
            // his #243 review: if someone deletes `.orderBy(asc(Template.id))`
            // from `listTemplates` (or `.orderBy(asc(Agreement.id))` from
            // `listAgreements`), paged reads silently return unstable rows
            // between pages. This asserts the fluent chain saw `orderBy()` at
            // all; the specific column argument is owned by the service test
            // that pins the SQL construction. Same guard for templates and
            // agreements since both share the drop-risk.
            it('apap://templates paged read invokes .orderBy on the fluent chain (stable-order guard)', async () => {
                mockDb._setReturn([templateRow]);
                await client.readResource({ uri: 'apap://templates?limit=50&offset=100' });
                expect(mockDb.orderBy).toHaveBeenCalled();
            });

            it('apap://agreements paged read invokes .orderBy on the fluent chain (stable-order guard)', async () => {
                mockDb._setReturn([agreementRow]);
                await client.readResource({ uri: 'apap://agreements?limit=50&offset=100' });
                expect(mockDb.orderBy).toHaveBeenCalled();
            });

            // Cache-hint inheritance from #201 is verified by code reading:
            // both paged callbacks route through the shared `getTemplates` /
            // `getAgreements` functions (mcp.ts:325, mcp.ts:333) that spread
            // `...CACHE_HINTS.templateList` / `.agreementList` (mcp.ts:227,
            // mcp.ts:258) into each content entry. Adding a runtime assertion
            // here fails today because the SDK's `ReadResourceResult` schema
            // strips top-level non-standard fields (pre-existing #199/#201
            // shape issue, out of scope for #217).

            it('apap://templates?limit=1000 clamps to 100 via the service', async () => {
                // Verify the observable contract (max 100 rows returned + hasMore)
                // without coupling the handler test to the service's +1 query detail.
                const rows = Array.from({ length: 105 }, (_, i) => ({
                    ...templateRow,
                    id: i + 1,
                    uri: `test://template/${i + 1}`,
                }));
                mockDb._setReturn(rows);
                const result = await client.readResource({ uri: 'apap://templates?limit=1000&offset=0' });

                expect(result.contents).toHaveLength(100);
                expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(true);
                const nextOffset = (result as { _meta?: { nextOffset?: number } })._meta?.nextOffset;
                expect(nextOffset).toBe(100);
                expect(mockDb.offset).toHaveBeenCalledWith(0);

                mockDb._setReturn(rows.slice(100));
                const next = await client.readResource({ uri: `apap://templates?limit=1000&offset=${nextOffset}` });
                expect(next.contents).toHaveLength(5);
                expect((next.contents[0] as any).uri).toBe('apap://templates/101');
                expect((next as { _meta?: { hasMore?: boolean; nextOffset?: number } })._meta).toEqual({ hasMore: false });
            });

            it('apap://templates?limit=0 clamps to 1 via the service', async () => {
                mockDb._setReturn([
                    templateRow,
                    { ...templateRow, id: 2, uri: 'test://template/2' },
                ]);
                const result = await client.readResource({ uri: 'apap://templates?limit=0&offset=0' });

                expect(result.contents).toHaveLength(1);
                expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(true);
                expect((result as { _meta?: { nextOffset?: number } })._meta?.nextOffset).toBe(1);
                expect(mockDb.offset).toHaveBeenCalledWith(0);
            });

            it('apap://templates (bare URI) still returns limit=100 offset=0 (backwards compat)', async () => {
                mockDb._setReturn([templateRow]);
                const result = await client.readResource({ uri: 'apap://templates' });

                expect(mockDb.offset).toHaveBeenCalledWith(0);
                expect(result.contents).toHaveLength(1);
            });

            it('apap://agreements?limit=50&offset=100 threads paging into the service', async () => {
                mockDb._setReturn([agreementRow]);
                const result = await client.readResource({ uri: 'apap://agreements?limit=50&offset=100' });

                expect(mockDb.offset).toHaveBeenCalledWith(100);
                expect(result.contents).toHaveLength(1);
                expect((result.contents[0] as any).uri).toBe('apap://agreements/2');

                const parsed = JSON.parse((result.contents[0] as any).text);
                expect(parsed.uri).toBe('test://agreement/2');
                expect(parsed.template).toBe('test://template/1');
                expect(parsed.agreementStatus).toBe('active');
                expect(JSON.parse(parsed.data).foo).toBe('bar');
                expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
                expect(parsed.$identifier).toBe('test://agreement/2');
            });

            it('apap://agreements (bare URI) still returns limit=100 offset=0 (backwards compat)', async () => {
                mockDb._setReturn([agreementRow]);
                const result = await client.readResource({ uri: 'apap://agreements' });

                expect(mockDb.offset).toHaveBeenCalledWith(0);
                expect(result.contents).toHaveLength(1);
            });

            // Empty query-string values (`?limit=&offset=`): the SDK's
            // UriTemplate regex requires `=([^&]+)` per param — non-empty is
            // mandatory. So this URI matches NEITHER the static exact-URI
            // resource nor the template, and the SDK raises
            // ResourceNotFoundError. Pin the behavior so we notice if the SDK
            // ever loosens it (in which case pageOpts' empty-string branch
            // would take over and default to full-page).
            it('apap://templates?limit=&offset= surfaces the SDK ResourceNotFoundError', async () => {
                await expect(
                    client.readResource({ uri: 'apap://templates?limit=&offset=' }),
                ).rejects.toThrow(/apap:\/\/templates\?limit=&offset=/);
            });

            // Partial URI (offset param entirely absent, not empty). The SDK's
            // UriTemplate regex for `{?limit,offset}` compiles both params as
            // required and non-empty, so this URI matches NEITHER the static
            // exact-URI resource nor the template — the SDK raises
            // ResourceNotFoundError. Same failure shape as the empty-string
            // case above; pinned separately because "param absent" and "param
            // empty" are different SDK code paths.
            it('apap://templates?limit=50 (partial URI, offset absent) surfaces ResourceNotFoundError', async () => {
                await expect(
                    client.readResource({ uri: 'apap://templates?limit=50' }),
                ).rejects.toThrow(/apap:\/\/templates\?limit=50/);
            });

            // #244: paged reads carry `_meta.hasMore` using a `limit + 1`
            // lookahead query so exact-multiple page sizes accurately report
            // `hasMore: false` without requiring an extra empty probe.
            describe('_meta.hasMore signal (#244)', () => {
                it('apap://templates paged read where returned count > limit reports hasMore: true and slices to limit', async () => {
                    mockDb._setReturn([
                        templateRow,
                        { ...templateRow, id: 2, uri: 'test://template/2' },
                        { ...templateRow, id: 3, uri: 'test://template/3' },
                    ]);
                    const result = await client.readResource({ uri: 'apap://templates?limit=2&offset=0' });
                    expect(result.contents).toHaveLength(2);
                    expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(true);
                    expect((result as { _meta?: { nextOffset?: number } })._meta?.nextOffset).toBe(2);
                });

                it('apap://templates paged read where returned count == limit reports hasMore: false', async () => {
                    mockDb._setReturn([templateRow, { ...templateRow, id: 2, uri: 'test://template/2' }]);
                    const result = await client.readResource({ uri: 'apap://templates?limit=2&offset=0' });
                    expect(result.contents).toHaveLength(2);
                    expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(false);
                    expect((result as { _meta?: { nextOffset?: number } })._meta?.nextOffset).toBeUndefined();
                });

                it('apap://templates paged read where returned count < limit reports hasMore: false', async () => {
                    mockDb._setReturn([templateRow]);
                    const result = await client.readResource({ uri: 'apap://templates?limit=10&offset=0' });
                    expect(result.contents).toHaveLength(1);
                    expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(false);
                });

                it('apap://agreements paged read where returned count > limit reports hasMore: true and slices to limit', async () => {
                    mockDb._setReturn([
                        agreementRow,
                        { ...agreementRow, id: 3 },
                        { ...agreementRow, id: 4 },
                    ]);
                    const result = await client.readResource({ uri: 'apap://agreements?limit=2&offset=0' });
                    expect(result.contents).toHaveLength(2);
                    expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(true);
                    expect((result as { _meta?: { nextOffset?: number } })._meta?.nextOffset).toBe(2);
                });

                it('apap://agreements paged read where returned count == limit reports hasMore: false', async () => {
                    mockDb._setReturn([agreementRow, { ...agreementRow, id: 3 }]);
                    const result = await client.readResource({ uri: 'apap://agreements?limit=2&offset=0' });
                    expect(result.contents).toHaveLength(2);
                    expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(false);
                    expect((result as { _meta?: { nextOffset?: number } })._meta?.nextOffset).toBeUndefined();
                });

                it('apap://agreements paged read where returned count < limit reports hasMore: false', async () => {
                    mockDb._setReturn([agreementRow]);
                    const result = await client.readResource({ uri: 'apap://agreements?limit=10&offset=0' });
                    expect(result.contents).toHaveLength(1);
                    expect((result as { _meta?: { hasMore?: boolean } })._meta?.hasMore).toBe(false);
                });
            });

            describe('resource ServiceError conversion', () => {
                it.each([
                    ['apap://templates', 'templates:list', 'apap:templates:read'],
                    ['apap://templates?limit=10&offset=0', 'templates:list', 'apap:templates:read'],
                    ['apap://templates/1', 'templates:read', 'apap:templates:read'],
                    ['apap://agreements', 'agreements:list', 'apap:agreements:read'],
                    ['apap://agreements?limit=10&offset=0', 'agreements:list', 'apap:agreements:read'],
                    ['apap://agreements/1', 'agreements:read', 'apap:agreements:read'],
                ])('converts %s authorization ServiceError to InvalidRequest', async (uri, expectedAction, requiredScope) => {
                    const restore = registerAuthorizationPolicy({
                        authorize(_context, action) {
                            if (action === expectedAction) {
                                throw new ServiceError(
                                    'INSUFFICIENT_SCOPE',
                                    403,
                                    'The authenticated principal is not authorized for this operation.',
                                    { action, requiredScope },
                                );
                            }
                        },
                    });
                    try {
                        await expect(client.readResource({ uri })).rejects.toMatchObject({
                            code: ProtocolErrorCode.InvalidRequest,
                            data: {
                                error: {
                                    code: 'INSUFFICIENT_SCOPE',
                                    details: { action: expectedAction, requiredScope },
                                },
                            },
                        });
                    } finally {
                        restore();
                    }
                });

                it('does not mask unexpected non-ServiceError failures as 4xx', async () => {
                    mockDb.offset.mockRejectedValueOnce(new Error('DB connection lost'));
                    await expect(client.readResource({ uri: 'apap://templates' })).rejects.toMatchObject({
                        code: ProtocolErrorCode.InternalError,
                    });
                });
            });
        });
    });
});

// =====================================================================
// Concerto model serialization and validation round-trips (#258)
// =====================================================================
describe('Concerto MCP resource serialization (#258)', () => {
    let concertoSerializer: Serializer;

    beforeAll(async () => {
        const mm = new ModelManager({ addMetamodel: true });
        mm.addCTOModel(PROTOCOL_CTO, 'protocol.cto', true);
        await mm.updateExternalModels();
        const factory = new Factory(mm);
        concertoSerializer = new Serializer(factory, mm);
    }, 30000);

    const validAgreementRow: Record<string, any> = {
        id: 42,
        uri: 'test://agreement/42',
        template: 'resource:org.accordproject.protocol@1.0.0.Template#test://template/10',
        templateHash: 'abcdef0123456789',
        agreementStatus: 'DRAFT',
        data: { price: 100, currency: 'USD' },
        state: { currentStep: 'drafting' },
        signatures: null,
        attachments: null,
    };

    const validTemplateRow: Record<string, any> = {
        id: 10,
        uri: 'test://template/10',
        hash: 'fedcba9876543210',
        author: 'Test Author',
        version: '1.0.0',
        license: 'Apache-2.0',
        metadata: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
            runtime: 'node',
            template: 'test',
            cicero: '0.22.0',
        },
        templateModel: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
            typeName: 'org.accordproject.test.TestModel',
        },
        text: {
            $class: 'org.accordproject.protocol@1.0.0.Text',
            templateText: 'Contract text',
        },
        logo: null,
        sampleRequest: { sample: 'value' },
    };

    it('toJsonScalar preserves JSON strings and stringifies objects without double-encoding', () => {
        const rawJson = '{"key":"val"}';
        expect(toJsonScalar(rawJson)).toBe(rawJson);
        expect(toJsonScalar({ key: 'val' })).toBe(rawJson);
        expect(toJsonScalar(null)).toBe('{}');
    });

    it('agreementToConcerto projects valid Concerto Agreement, omitting DB fields and nulls', () => {
        const payload = agreementToConcerto(validAgreementRow as any);
        expect(payload.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
        expect(payload.$identifier).toBe('test://agreement/42');
        expect(payload.id).toBeUndefined();
        expect(payload.templateHash).toBeUndefined();
        expect('signatures' in payload).toBe(false);
        expect(typeof payload.data).toBe('string');
        expect(typeof payload.state).toBe('string');

        // Validates and round-trips cleanly through Concerto Serializer
        const instance = concertoSerializer.fromJSON(payload, {
            acceptResourcesForRelationships: false,
            validate: true,
        });
        expect(concertoSerializer.toJSON(instance)).toBeDefined();

        // Leaky raw DB row with id/templateHash fails Concerto validation
        expect(() =>
            concertoSerializer.fromJSON(
                { ...payload, id: 42, templateHash: 'hash' },
                { acceptResourcesForRelationships: false, validate: true }
            )
        ).toThrow(/Unexpected properties for type/);

        // Unstringified object data fails Concerto validation
        expect(() =>
            concertoSerializer.fromJSON(
                { ...payload, data: { price: 100 } },
                { acceptResourcesForRelationships: false, validate: true }
            )
        ).toThrow(/Expected value at path `\$\.data` to be of type `String`/);
    });

    it('stores a bare ap:// template as a relationship that agreementToConcerto can validate', async () => {
        const bare = 'ap://latedeliveryandpenalty@1.0.0#abc123';
        const validated = await validateAgreementBody({
            uri: 'apap://agreement-1',
            template: bare,
            agreementStatus: 'DRAFT',
            data: { price: 10 },
        });
        expect(validated.success).toBe(true);
        expect(validated.data.template).toBe(
            'resource:org.accordproject.protocol@1.0.0.Template#' + bare,
        );

        // Drizzle parses the json column back to an object on read. The MCP
        // projection has to validate against that shape, with the normalized template.
        const payload = agreementToConcerto({
            id: 1,
            uri: 'apap://agreement-1',
            data: { price: 10 },
            template: validated.data.template,
            templateHash: null,
            state: null,
            agreementStatus: 'DRAFT',
            agreementParties: null,
            signatures: null,
            historyEntries: null,
            attachments: null,
            references: null,
            metadata: null,
        } as any);
        const instance = concertoSerializer.fromJSON(payload, {
            acceptResourcesForRelationships: false,
            validate: true,
        });
        expect(instance).toBeDefined();
    }, 30000);

    it('templateToConcerto projects valid Concerto Template, omitting DB fields and nulls', () => {
        const payload = templateToConcerto(validTemplateRow as any);
        expect(payload.$class).toBe('org.accordproject.protocol@1.0.0.Template');
        expect(payload.$identifier).toBe(validTemplateRow.uri);
        expect(payload.id).toBeUndefined();
        expect(payload.hash).toBeUndefined();
        expect('logo' in payload).toBe(false);
        expect(typeof payload.sampleRequest).toBe('string');

        // Validates and round-trips cleanly through Concerto Serializer
        const instance = concertoSerializer.fromJSON(payload, {
            acceptResourcesForRelationships: false,
            validate: true,
        });
        expect(concertoSerializer.toJSON(instance)).toBeDefined();

        // Leaky raw DB row with id/hash fails Concerto validation
        expect(() =>
            concertoSerializer.fromJSON(
                { ...payload, id: 10, hash: 'hash' },
                { acceptResourcesForRelationships: false, validate: true }
            )
        ).toThrow(/Unexpected properties for type/);
    });

    describe('endpoint serialization and resource URI verification', () => {
        let client: Client;
        let mockDb: any;

        beforeEach(async () => {
            mockDb = createMockDb();
            const transports = InMemoryTransport.createLinkedPair();
            const server = getServer(createLegacyPolicyContext(mockDb));
            await server.connect(transports[1]);
            client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
            await client.connect(transports[0]);
        });

        afterEach(async () => {
            if (client) {
                await client.close();
            }
        });

        it('apap://agreements/:id resource emits Concerto-valid Agreement preserving MCP resource URI', async () => {
            mockDb._setReturn([validAgreementRow]);
            const result = await client.readResource({ uri: 'apap://agreements/42' });

            expect(result.contents[0].uri).toBe('apap://agreements/42');
            const parsed = JSON.parse((result.contents[0] as any).text);
            expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
            expect(parsed.$identifier).toBe('test://agreement/42');
            expect(parsed.id).toBeUndefined();

            const instance = concertoSerializer.fromJSON(parsed, {
                acceptResourcesForRelationships: false,
                validate: true,
            });
            expect(instance).toBeDefined();
        });

        it('apap://agreements paged resource emits outer Concerto-valid Agreement objects', async () => {
            mockDb._setReturn([validAgreementRow]);
            const result = await client.readResource({ uri: 'apap://agreements?limit=10&offset=0' });

            expect(result.contents[0].uri).toBe('apap://agreements/42');
            const parsed = JSON.parse((result.contents[0] as any).text);
            expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Agreement');
            expect(parsed.uri).toBe('test://agreement/42');
            expect(parsed.template).toBe(validAgreementRow.template);
            expect(typeof parsed.data).toBe('string');

            const instance = concertoSerializer.fromJSON(parsed, {
                acceptResourcesForRelationships: false,
                validate: true,
            });
            expect(instance).toBeDefined();
        });

        it('apap://templates/:id resource emits Concerto-valid Template preserving MCP resource URI', async () => {
            mockDb._setReturn([validTemplateRow]);
            const result = await client.readResource({ uri: 'apap://templates/10' });

            expect(result.contents[0].uri).toBe('apap://templates/10');
            const parsed = JSON.parse((result.contents[0] as any).text);
            expect(parsed.$class).toBe('org.accordproject.protocol@1.0.0.Template');
            expect(parsed.$identifier).toBe(validTemplateRow.uri);
            expect(parsed.id).toBeUndefined();
            expect(parsed.hash).toBeUndefined();

            const instance = concertoSerializer.fromJSON(parsed, {
                acceptResourcesForRelationships: false,
                validate: true,
            });
            expect(instance).toBeDefined();
        });
    });
});

describe('URI identifier resolution in MCP tools and resources', () => {
    const validAgreementRow: Record<string, any> = {
        id: 42,
        uri: 'test://agreement/42',
        template: 'resource:org.accordproject.protocol@1.0.0.Template#test://template/10',
        templateHash: 'abcdef0123456789',
        agreementStatus: 'DRAFT',
        data: { price: 100, currency: 'USD' },
        state: { currentStep: 'drafting' },
        signatures: null,
        attachments: null,
    };

    const validTemplateRow: Record<string, any> = {
        id: 10,
        uri: 'test://template/10',
        hash: 'fedcba9876543210',
        author: 'Test Author',
        version: '1.0.0',
        license: 'Apache-2.0',
        metadata: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
            runtime: 'node',
            template: 'test',
            cicero: '0.22.0',
        },
        templateModel: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
            typeName: 'org.accordproject.test.TestModel',
        },
        text: {
            $class: 'org.accordproject.protocol@1.0.0.Text',
            templateText: 'Contract text',
        },
        logo: null,
        sampleRequest: { sample: 'value' },
    };

    let client: Client;
    let mockDb: any;

    function createTriggerModelTemplate() {
        const mm = new ModelManager();
        mm.addCTOModel('namespace test@1.0.0\ntransaction Request { o String msg }', 'test.cto');
        return {
            getRequestTypes: () => ['test@1.0.0.Request'],
            getModelManager: () => mm,
            isStateful: () => true,
        } as any;
    }

    beforeEach(async () => {
        mockDb = createMockDb();
        const transports = InMemoryTransport.createLinkedPair();
        const server = getServer(createLegacyPolicyContext(mockDb));
        await server.connect(transports[1]);
        client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
        await client.connect(transports[0]);
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        if (client) {
            await client.close();
        }
    });

    it('getAgreement tool resolves an agreement by URI', async () => {
        mockDb._setReturn([validAgreementRow]);
        const result = await client.callTool({
            name: 'getAgreement',
            arguments: { agreementId: validAgreementRow.uri },
        });

        expect(result.isError).toBeFalsy();
        const parsed = JSON.parse((result.content as any[])[0].text);
        expect(parsed.$identifier).toBe(validAgreementRow.uri);
    });

    it('getTemplate tool resolves a template by URI', async () => {
        mockDb._setReturn([validTemplateRow]);
        const result = await client.callTool({
            name: 'getTemplate',
            arguments: { templateId: validTemplateRow.uri },
        });

        expect(result.isError).toBeFalsy();
        const parsed = JSON.parse((result.content as any[])[0].text);
        expect(parsed.$identifier).toBe(validTemplateRow.uri);
    });

    it('getAgreement tool returns AGREEMENT_NOT_FOUND when agreement URI does not exist', async () => {
        mockDb._setReturn([]);
        const result = await client.callTool({
            name: 'getAgreement',
            arguments: { agreementId: 'test://agreement/missing' },
        });

        expect(result.isError).toBe(true);
        const payload = JSON.parse((result.content as any[])[0].text);
        expect(payload.error.code).toBe('AGREEMENT_NOT_FOUND');
    });

    it('getTemplate tool returns TEMPLATE_NOT_FOUND when template URI does not exist', async () => {
        mockDb._setReturn([]);
        const result = await client.callTool({
            name: 'getTemplate',
            arguments: { templateId: 'test://template/missing' },
        });

        expect(result.isError).toBe(true);
        const payload = JSON.parse((result.content as any[])[0].text);
        expect(payload.error.code).toBe('TEMPLATE_NOT_FOUND');
    });

    it('apap://agreements/{agreementId} resource resolves an agreement URI', async () => {
        mockDb._setReturn([validAgreementRow]);
        const resourceUri = `apap://agreements/${encodeURIComponent(validAgreementRow.uri)}`;
        const result = await client.readResource({ uri: resourceUri });

        expect(result.contents[0].uri).toBe(resourceUri);
        const parsed = JSON.parse((result.contents[0] as any).text);
        expect(parsed.$identifier).toBe(validAgreementRow.uri);
    });

    it('apap://templates/{templateId} resource resolves a template URI', async () => {
        mockDb._setReturn([validTemplateRow]);
        const resourceUri = `apap://templates/${encodeURIComponent(validTemplateRow.uri)}`;
        const result = await client.readResource({ uri: resourceUri });

        expect(result.contents[0].uri).toBe(resourceUri);
        const parsed = JSON.parse((result.contents[0] as any).text);
        expect(parsed.$identifier).toBe(validTemplateRow.uri);
    });

    it('apap://agreements/{agreementId} resource returns AGREEMENT_NOT_FOUND when agreement URI does not exist', async () => {
        mockDb._setReturn([]);
        const resourceUri = `apap://agreements/${encodeURIComponent('test://agreement/missing')}`;
        await expect(client.readResource({ uri: resourceUri })).rejects.toMatchObject({
            code: ProtocolErrorCode.InvalidParams,
            data: { error: { code: 'AGREEMENT_NOT_FOUND' } },
        });
    });

    it('apap://templates/{templateId} resource returns TEMPLATE_NOT_FOUND when template URI does not exist', async () => {
        mockDb._setReturn([]);
        const resourceUri = `apap://templates/${encodeURIComponent('test://template/missing')}`;
        await expect(client.readResource({ uri: resourceUri })).rejects.toMatchObject({
            code: ProtocolErrorCode.InvalidParams,
            data: { error: { code: 'TEMPLATE_NOT_FOUND' } },
        });
    });

    it('apap://agreements/{agreementId} rejects malformed percent-encoding (%ZZ)', async () => {
        await expect(client.readResource({ uri: 'apap://agreements/%ZZ' })).rejects.toMatchObject({
            code: ProtocolErrorCode.InvalidParams,
            data: { error: { code: 'INVALID_IDENTIFIER' } },
        });
    });

    it('apap://templates/{templateId} rejects malformed percent-encoding (%E0%A4%A)', async () => {
        await expect(client.readResource({ uri: 'apap://templates/%E0%A4%A' })).rejects.toMatchObject({
            code: ProtocolErrorCode.InvalidParams,
            data: { error: { code: 'INVALID_IDENTIFIER' } },
        });
    });

    it('convert-agreement-to-format returns AGREEMENT_NOT_FOUND when agreement URI does not exist', async () => {
        mockDb._setReturn([]);
        const result = await client.callTool({
            name: 'convert-agreement-to-format',
            arguments: { agreementId: 'test://agreement/missing', format: 'markdown' },
        });

        expect(result.isError).toBe(true);
        const payload = JSON.parse((result.content as any[])[0].text);
        expect(payload.error.code).toBe('AGREEMENT_NOT_FOUND');
    });

    it('trigger-agreement returns AGREEMENT_NOT_FOUND when agreement URI does not exist', async () => {
        mockDb._setReturn([]);
        const result = await client.callTool({
            name: 'trigger-agreement',
            arguments: { agreementId: 'test://agreement/missing', payload: { $class: 'test.Request' } },
        });

        expect(result.isError).toBe(true);
        const payload = JSON.parse((result.content as any[])[0].text);
        expect(payload.error.code).toBe('AGREEMENT_NOT_FOUND');
    });

    it('convert-agreement-to-format resolves an agreement URI via id-only projection', async () => {
        mockDb.limit
            .mockResolvedValueOnce([{ id: validAgreementRow.id }])
            .mockResolvedValueOnce([validAgreementRow])
            .mockResolvedValueOnce([validTemplateRow]);
        mockedTemplateBuilder.templateFromDatabase.mockResolvedValue({} as any);
        jest.spyOn(TemplateArchiveProcessor.prototype, 'draft').mockResolvedValue('Rendered markdown');

        const result = await client.callTool({
            name: 'convert-agreement-to-format',
            arguments: { agreementId: validAgreementRow.uri, format: 'markdown' },
        });

        expect(result.isError).toBeFalsy();
        expect((result.content as any[])[0].text).toBe('Rendered markdown');
        expect(mockDb.select).toHaveBeenNthCalledWith(1, { id: Agreement.id });
    });

    it('trigger-agreement succeeds with an agreement URI via id-only projection', async () => {
        mockDb.limit
            .mockResolvedValueOnce([{ id: validAgreementRow.id }])
            .mockResolvedValueOnce([validAgreementRow])
            .mockResolvedValueOnce([validTemplateRow])
            .mockResolvedValueOnce([validAgreementRow]);
        mockedTemplateBuilder.templateFromDatabase.mockResolvedValue(createTriggerModelTemplate());
        const triggerSpy = jest
            .spyOn(TemplateArchiveProcessor.prototype, 'trigger')
            .mockResolvedValue({ result: { ok: true }, state: { count: 1 } } as any);

        const result = await client.callTool({
            name: 'trigger-agreement',
            arguments: {
                agreementId: validAgreementRow.uri,
                payload: { $class: 'test@1.0.0.Request', msg: 'hello' },
            },
        });

        expect(result.isError).toBeFalsy();
        const parsed = JSON.parse((result.content as any[])[0].text);
        expect(parsed).toEqual({ result: { ok: true }, state: { count: 1 } });
        expect(triggerSpy).toHaveBeenCalledTimes(1);
        expect(mockDb.select).toHaveBeenNthCalledWith(1, { id: Agreement.id });
    });

    describe('scope authorization parity for URI identifiers', () => {
        const denyActions = (...denied: string[]) =>
            registerAuthorizationPolicy({
                authorize(_context, action) {
                    if (denied.includes(action)) {
                        throw new ServiceError(
                            'INSUFFICIENT_SCOPE',
                            403,
                            'The authenticated principal is not authorized for this operation.',
                            { action },
                        );
                    }
                },
            });

        it('convert-agreement-to-format with URI succeeds without agreements:read', async () => {
            const restore = denyActions('agreements:read');
            try {
                mockDb.limit
                    .mockResolvedValueOnce([{ id: validAgreementRow.id }])
                    .mockResolvedValueOnce([validAgreementRow])
                    .mockResolvedValueOnce([validTemplateRow]);
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValue({} as any);
                jest.spyOn(TemplateArchiveProcessor.prototype, 'draft').mockResolvedValue('Rendered markdown');

                const result = await client.callTool({
                    name: 'convert-agreement-to-format',
                    arguments: { agreementId: validAgreementRow.uri, format: 'markdown' },
                });

                expect(result.isError).toBeFalsy();
                expect((result.content as any[])[0].text).toBe('Rendered markdown');
            } finally {
                restore();
            }
        });

        it('trigger-agreement with URI succeeds without agreements:read', async () => {
            const restore = denyActions('agreements:read');
            try {
                mockDb.limit
                    .mockResolvedValueOnce([{ id: validAgreementRow.id }])
                    .mockResolvedValueOnce([validAgreementRow])
                    .mockResolvedValueOnce([validTemplateRow])
                    .mockResolvedValueOnce([validAgreementRow]);
                mockedTemplateBuilder.templateFromDatabase.mockResolvedValue(createTriggerModelTemplate());
                jest
                    .spyOn(TemplateArchiveProcessor.prototype, 'trigger')
                    .mockResolvedValue({ result: { ok: true }, state: { count: 1 } } as any);

                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: {
                        agreementId: validAgreementRow.uri,
                        payload: { $class: 'test@1.0.0.Request', msg: 'hello' },
                    },
                });

                expect(result.isError).toBeFalsy();
            } finally {
                restore();
            }
        });

        it('convert-agreement-to-format with URI returns INSUFFICIENT_SCOPE when agreements:convert is denied', async () => {
            const restore = denyActions('agreements:convert');
            try {
                const result = await client.callTool({
                    name: 'convert-agreement-to-format',
                    arguments: { agreementId: validAgreementRow.uri, format: 'markdown' },
                });

                expect(result.isError).toBe(true);
                const payload = JSON.parse((result.content as any[])[0].text);
                expect(mockDb.select).not.toHaveBeenCalled();
                expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
            } finally {
                restore();
            }
        });

        it('trigger-agreement with URI returns INSUFFICIENT_SCOPE when agreements:trigger is denied', async () => {
            const restore = denyActions('agreements:trigger');
            try {
                const result = await client.callTool({
                    name: 'trigger-agreement',
                    arguments: {
                        agreementId: validAgreementRow.uri,
                        payload: { $class: 'test.Request', msg: 'hello' },
                    },
                });

                expect(result.isError).toBe(true);
                const payload = JSON.parse((result.content as any[])[0].text);
                expect(mockDb.select).not.toHaveBeenCalled();
                expect(payload.error.code).toBe('INSUFFICIENT_SCOPE');
            } finally {
                restore();
            }
        });

        it('getAgreement tool and resource with URI require agreements:read', async () => {
            const restore = denyActions('agreements:read');
            try {
                const toolRes = await client.callTool({
                    name: 'getAgreement',
                    arguments: { agreementId: validAgreementRow.uri },
                });
                expect(toolRes.isError).toBe(true);
                expect(JSON.parse((toolRes.content as any[])[0].text).error.code).toBe('INSUFFICIENT_SCOPE');

                const resourceUri = `apap://agreements/${encodeURIComponent(validAgreementRow.uri)}`;
                await expect(client.readResource({ uri: resourceUri })).rejects.toMatchObject({
                    code: ProtocolErrorCode.InvalidRequest,
                    data: { error: { code: 'INSUFFICIENT_SCOPE' } },
                });
            } finally {
                restore();
            }
        });

        it('getTemplate tool and resource with URI require templates:read', async () => {
            const restore = denyActions('templates:read');
            try {
                const toolRes = await client.callTool({
                    name: 'getTemplate',
                    arguments: { templateId: validTemplateRow.uri },
                });
                expect(toolRes.isError).toBe(true);
                expect(JSON.parse((toolRes.content as any[])[0].text).error.code).toBe('INSUFFICIENT_SCOPE');

                const resourceUri = `apap://templates/${encodeURIComponent(validTemplateRow.uri)}`;
                await expect(client.readResource({ uri: resourceUri })).rejects.toMatchObject({
                    code: ProtocolErrorCode.InvalidRequest,
                    data: { error: { code: 'INSUFFICIENT_SCOPE' } },
                });
            } finally {
                restore();
            }
        });
    });
});
