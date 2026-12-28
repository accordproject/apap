import { jest } from '@jest/globals';
import { InMemoryTransport, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { getServer } from './mcp';
import { createLegacyPolicyContext, createPolicyContext } from '../services/policy';
import { AuthenticatedPrincipal } from '../auth/types';
import { Agreement, Template } from '../db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as agreementService from '../services/agreementService';

const SAMPLE_AGREEMENT: Record<string, unknown> = {
    id: 1,
    uri: 'ap://agreement-1',
    template: 'ap://latedeliveryandpenalty@0.15.0#hash1',
    data: { $class: 'org.example.Contract' },
    agreementStatus: 'SIGNING',
    agreementParties: [],
    historyEntries: [],
    attachments: [],
    signatures: [],
    termsHash: 'terms-hash-1',
    atr: null,
    atrHash: null,
    state: null,
    metadata: {
        values: [
            { key: 'lcp.acceptanceRequired', value: 'true' },
            { key: 'lcp.contact.legal', value: 'legal@example.test' },
        ],
    },
};

function createMockDb(agreementRows: any[] = [SAMPLE_AGREEMENT]) {
    const dialect = new PgDialect();
    return {
        select: jest.fn(() => {
            let targetTable: unknown;
            let params: unknown[] = [];
            const chain: any = {
                from: jest.fn((t: unknown) => {
                    targetTable = t;
                    return chain;
                }),
                where: jest.fn((cond: any) => {
                    if (cond) {
                        params = dialect.sqlToQuery(cond).params;
                    }
                    return chain;
                }),
                limit: jest.fn(() => chain),
                then: (resolve: (val: any) => any, reject?: (err: any) => any) => {
                    const source = targetTable === Agreement ? agreementRows : targetTable === Template ? [] : [];
                    const filtered = params.length > 0 && typeof params[0] === 'number'
                        ? source.filter((r) => r.id === params[0])
                        : source;
                    return Promise.resolve(filtered).then(resolve, reject);
                },
            };
            return chain;
        }),
    } as any;
}

async function connectClient(context: ReturnType<typeof createLegacyPolicyContext>) {
    const server = getServer(context);
    const client = new Client({ name: 'mcp-lcp-test', version: '1.0.0' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return {
        client,
        close: async () => {
            await client.close();
            await server.close();
        },
    };
}

describe('MCP Agreement Legal Context & Terms Resources', () => {
    const ORIGINAL_ENV = process.env;
    let convertSpy: ReturnType<typeof jest.spyOn>;
    let drafterSpy: ReturnType<typeof jest.spyOn>;

    beforeEach(() => {
        process.env = { ...ORIGINAL_ENV, APAP_PUBLIC_BASE_URL: 'https://apap.example.test' };
        convertSpy = jest.spyOn(agreementService, 'convertAgreement').mockResolvedValue('# Agreement Terms\n\nClause 1');
        drafterSpy = jest.spyOn(agreementService, 'createAgreementDrafter').mockResolvedValue(
            async () => '# Agreement Terms\n\nClause 1',
        );
    });

    afterEach(() => {
        process.env = ORIGINAL_ENV;
        convertSpy.mockRestore();
        drafterSpy.mockRestore();
    });

    it('lists legal-context and terms resource templates', async () => {
        const { client, close } = await connectClient(createLegacyPolicyContext(createMockDb()));
        try {
            const { resourceTemplates } = await client.listResourceTemplates();
            const uris = resourceTemplates.map((t) => t.uriTemplate);
            expect(uris).toContain('apap://agreements/{agreementId}/legal-context');
            expect(uris).toContain('apap://agreements/{agreementId}/terms');
        } finally {
            await close();
        }
    });

    it('reads apap://agreements/:id/legal-context and preserves the MCP resource URI', async () => {
        const { client, close } = await connectClient(createLegacyPolicyContext(createMockDb()));
        try {
            const result = await client.readResource({ uri: 'apap://agreements/1/legal-context' });
            expect(result.contents).toHaveLength(1);
            const entry = result.contents[0] as any;
            expect(entry.uri).toBe('apap://agreements/1/legal-context');
            expect(entry.mimeType).toBe('application/json');

            const doc = JSON.parse(entry.text);
            expect(doc.$class).toBe('org.accordproject.protocol@1.0.0.LegalContext');
            expect(doc.terms).toBe('https://apap.example.test/agreements/1/terms');
            expect(doc.api).toBe('https://apap.example.test/agreements/1');
            expect(doc.atrHash).toMatch(/^0x[0-9a-f]{64}$/);
            expect(doc.acceptanceRequired).toBe(true);
            expect(doc.contact?.legal).toBe('legal@example.test');
        } finally {
            await close();
        }
    });

    it('reads apap://agreements/:id/terms as text/markdown', async () => {
        const { client, close } = await connectClient(createLegacyPolicyContext(createMockDb()));
        try {
            const result = await client.readResource({ uri: 'apap://agreements/1/terms' });
            expect(result.contents).toHaveLength(1);
            const entry = result.contents[0] as any;
            expect(entry.uri).toBe('apap://agreements/1/terms');
            expect(entry.mimeType).toBe('text/markdown');
            expect(entry.text).toBe('# Agreement Terms\n\nClause 1');
        } finally {
            await close();
        }
    });

    it.each(['abc', '0', '-1'])('rejects invalid agreementId %j with InvalidParams', async (badId) => {
        const { client, close } = await connectClient(createLegacyPolicyContext(createMockDb()));
        try {
            await expect(
                client.readResource({ uri: `apap://agreements/${badId}/legal-context` }),
            ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });

            await expect(
                client.readResource({ uri: `apap://agreements/${badId}/terms` }),
            ).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
        } finally {
            await close();
        }
    });

    it('maps missing agreement on legal-context to InvalidParams with AGREEMENT_NOT_FOUND', async () => {
        const { client, close } = await connectClient(createLegacyPolicyContext(createMockDb([])));
        try {
            await expect(
                client.readResource({ uri: 'apap://agreements/999/legal-context' }),
            ).rejects.toMatchObject({
                code: ProtocolErrorCode.InvalidParams,
                data: { error: { code: 'AGREEMENT_NOT_FOUND' } },
            });
        } finally {
            await close();
        }
    });

    it('enforces apap:agreements:read scope on both LCP resources', async () => {
        const principal = new AuthenticatedPrincipal('agent-no-read', undefined, [], [], {});
        const { client, close } = await connectClient(createPolicyContext(createMockDb(), principal));
        try {
            await expect(
                client.readResource({ uri: 'apap://agreements/1/legal-context' }),
            ).rejects.toMatchObject({
                code: ProtocolErrorCode.InvalidRequest,
                data: { error: { code: 'INSUFFICIENT_SCOPE' } },
            });

            await expect(
                client.readResource({ uri: 'apap://agreements/1/terms' }),
            ).rejects.toMatchObject({
                code: ProtocolErrorCode.InvalidRequest,
                data: { error: { code: 'INSUFFICIENT_SCOPE' } },
            });
        } finally {
            await close();
        }
    });
});
