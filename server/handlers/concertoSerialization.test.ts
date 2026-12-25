import fs from 'fs';
import path from 'path';
import request from 'supertest';
import express from 'express';
import OpenAPIBackend from 'openapi-backend';
import { Factory, ModelManager, Serializer } from '@accordproject/concerto-core';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import agreementsRouter from './agreements';
import sharedModelsRouter from './sharedmodels';
import { getServer } from './mcp';
import { agreementToConcerto, sharedModelToConcerto, templateToConcerto } from './concertoSerialization';
import { MODEL, type Agreement, type Template } from '../db/schema';
import { AuthenticatedPrincipal } from '../auth/types';
import * as agreementService from '../services/agreementService';
import { ApapA2AService } from '../services/a2aService';
import { createLegacyPolicyContext, createPolicyContext } from '../services/policy';

describe('sharedModelToConcerto', () => {
    const protocol = 'org.accordproject.protocol@1.0.0';

    it('stamps the required $class and preserves the model structure', () => {
        const model = { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] as string[] };
        const payload = sharedModelToConcerto({
            id: 1,
            uri: 'apap://sharedmodels/1',
            model,
        } as any);

        expect(payload).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.SharedModel',
            $identifier: 'apap://sharedmodels/1',
            uri: 'apap://sharedmodels/1',
            model,
        });
    });

    it('fills missing legacy CtoFile discriminators without mutating the row', () => {
        const ctoFile = {
            filename: 'legacy.cto',
            contents: 'namespace example@1.0.0\nconcept Legacy { o String name }',
        };
        const taggedCtoFile = {
            $class: protocol + '.CtoFile',
            filename: 'tagged.cto',
            contents: 'namespace types@1.0.0\nconcept Extra {}',
        };
        const row = {
            id: 1,
            uri: 'apap://sharedmodels/1',
            model: {
                $class: protocol + '.CtoModel',
                ctoFiles: [ctoFile, taggedCtoFile],
            },
        };
        const original = JSON.parse(JSON.stringify(row));

        const payload = sharedModelToConcerto(row as any);

        expect(payload).toEqual({
            $class: protocol + '.SharedModel',
            $identifier: row.uri,
            uri: row.uri,
            model: {
                $class: protocol + '.CtoModel',
                ctoFiles: [{ ...ctoFile, $class: protocol + '.CtoFile' }, taggedCtoFile],
            },
        });
        expect((payload.model as any).ctoFiles[1]).toBe(taggedCtoFile);
        expect(row).toStrictEqual(original);
        expect(row.model.ctoFiles[0]).toBe(ctoFile);
    });

    it('leaves JsonModel, missing and non-array ctoFiles models untouched', () => {
        const jsonModel = {
            $class: protocol + '.JsonModel',
            model: { $class: 'concerto.metamodel@0.4.0.Model', namespace: 'example@1.0.0' },
        };
        const nonArrayCtoFiles = {
            $class: protocol + '.CtoModel',
            ctoFiles: { filename: 'legacy.cto', contents: 'namespace example@1.0.0' },
        };
        const missingCtoFiles = { $class: protocol + '.CtoModel' };

        for (const model of [jsonModel, nonArrayCtoFiles, missingCtoFiles]) {
            const payload = sharedModelToConcerto({
                id: 1,
                uri: 'apap://sharedmodels/1',
                model,
            } as any);
            expect(payload.model).toBe(model);
        }

        const payloadWithNullModel = sharedModelToConcerto({
            id: 1,
            uri: 'apap://sharedmodels/1',
            model: null,
        } as any);
        expect(payloadWithNullModel.model).toBeNull();
    });
});

describe('templateToConcerto', () => {
    const protocol = 'org.accordproject.protocol@1.0.0';
    const metadata = { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' };
    const typeName = 'example@1.0.0.TemplateModel';
    const templateText = 'Example';
    const taggedRow: typeof Template.$inferSelect = {
        id: 7,
        uri: 'apap://templates/example',
        hash: null,
        author: 'Accord Project',
        displayName: null,
        version: '1.0.0',
        description: null,
        license: 'Apache-2.0',
        keywords: null,
        logo: null,
        logic: null,
        sampleRequest: null,
        metadata: { $class: protocol + '.TemplateMetadata', ...metadata },
        templateModel: {
            $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
            typeName,
            model: { $class: 'org.accordproject.protocol@1.0.0.JsonModel' },
        },
        text: { $class: 'org.accordproject.protocol@1.0.0.Text', templateText },
    };

    it('preserves tagged concepts and omits absent optional fields', () => {
        const row = taggedRow;

        expect(templateToConcerto(row)).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.Template',
            $identifier: row.uri,
            uri: row.uri,
            author: row.author,
            version: row.version,
            license: row.license,
            metadata: row.metadata,
            templateModel: row.templateModel,
            text: row.text,
        });
    });

    it('fills missing legacy archive discriminators without mutating the row', () => {
        const ctoFile = {
            filename: 'example.cto',
            contents: 'namespace example@1.0.0\nconcept TemplateModel { o String name }',
        };
        const taggedCtoFile = {
            $class: protocol + '.CtoFile',
            filename: 'types.cto',
            contents: 'namespace types@1.0.0\nconcept Extra {}',
        };
        const code = {
            id: 'logic/logic.ts',
            type: 'TYPESCRIPT',
            encoding: 'PLAIN_TEXT',
            value: 'export {};',
        };
        const taggedCode = { ...code, id: 'logic/helpers.ts', $class: protocol + '.Code' };
        const stateType = 'example@1.0.0.State';
        const sampleRequest = '{"name":"Ada"}';
        const row = {
            ...taggedRow,
            metadata,
            templateModel: {
                typeName,
                model: {
                    $class: protocol + '.CtoModel',
                    ctoFiles: [ctoFile, taggedCtoFile],
                },
            },
            text: { templateText },
            logo: { base64: 'aGk=', mimeType: 'text/plain' },
            logic: { stateType, codes: [code, taggedCode] },
            sampleRequest,
        };
        const original = JSON.parse(JSON.stringify(row));

        expect(templateToConcerto(row)).toMatchObject({
            metadata: { ...metadata, $class: protocol + '.TemplateMetadata' },
            templateModel: {
                $class: protocol + '.TemplateModel',
                typeName: row.templateModel.typeName,
                model: {
                    $class: protocol + '.CtoModel',
                    ctoFiles: [{ ...ctoFile, $class: protocol + '.CtoFile' }, taggedCtoFile],
                },
            },
            text: { ...row.text, $class: protocol + '.Text' },
            logo: { ...row.logo, $class: protocol + '.Blob' },
            logic: {
                $class: protocol + '.Logic',
                stateType,
                codes: [{ ...code, $class: protocol + '.Code' }, taggedCode],
            },
            sampleRequest,
        });
        expect(templateToConcerto({ ...row, sampleRequest: { name: 'Ada' } }).sampleRequest).toBe(sampleRequest);
        expect(row).toStrictEqual(original);
    });
});

describe('GET /sharedmodels/:id', () => {
    it('serves a Concerto SharedModel instead of the DB row', async () => {
        const row = {
            id: 1,
            uri: 'apap://sharedmodels/1',
            model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] as string[] },
        };
        const chain: any = {
            select: () => chain,
            from: () => chain,
            where: () => chain,
            limit: () => Promise.resolve([row]),
        };
        const app = express();
        app.use((_req, res, next) => {
            res.locals.db = chain;
            next();
        });
        app.use('/sharedmodels', sharedModelsRouter);

        const res = await request(app).get('/sharedmodels/1');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            $class: 'org.accordproject.protocol@1.0.0.SharedModel',
            $identifier: row.uri,
            uri: row.uri,
            model: row.model,
        });
    });
});

function createOfflineProtocolSerializer(): Serializer {
    const localProtocolCto = Buffer.from(MODEL, 'base64')
        .toString('utf8')
        .replace(/\s+from\s+https:\/\/[^\s]+/g, '');
    const mm = new ModelManager();
    mm.addCTOModel(
        'namespace concerto.metamodel@0.4.0\nconcept Property {}\nconcept ConceptDeclaration {}\nconcept Model {}',
        'metamodel.cto',
    );
    mm.addCTOModel('namespace org.accordproject.commonmark@0.5.0\nconcept Document {}', 'commonmark.cto');
    mm.addCTOModel(
        'namespace org.accordproject.party@0.2.0\nparticipant Party identified by partyId { o String partyId }',
        'party.cto',
    );
    mm.addCTOModel(localProtocolCto, 'protocol.cto');
    mm.validateModelFiles();
    return new Serializer(new Factory(mm), mm);
}

describe('agreementToConcerto', () => {
    const protocol = 'org.accordproject.protocol@1.0.0';
    let openapiContract: OpenAPIBackend;
    let concertoSerializer: Serializer;

    const untaggedNestedRow: typeof Agreement.$inferSelect = {
        id: 11,
        uri: 'apap://agreements/nested-11',
        data: { $class: 'org.example.hello@1.0.0.Hello', name: 'World' },
        template: 'resource:org.accordproject.protocol@1.0.0.Template#hello@1.0.0',
        templateHash: '0123456789abcdef',
        state: { $class: 'org.example.hello@1.0.0.HelloState', counter: 2 },
        agreementStatus: 'SIGNING',
        agreementParties: [
            {
                partyId: 'party-1',
                name: 'Alice',
                signatory: true,
                address: {
                    streetRoad: ['123 Main St'],
                    country: 'US',
                },
            },
            {
                partyId: 'party-2',
                name: 'Bob',
                signatory: false,
            },
        ],
        signatures: [
            {
                signatory: {
                    partyId: 'party-1',
                    name: 'Alice',
                    signatory: true,
                    address: {
                        streetRoad: ['123 Main St'],
                    },
                },
                signedAt: '2026-12-25T10:00:00.000Z',
                metadata: {
                    values: [{ key: 'ip', value: '203.0.113.10' }],
                },
                signatureImage: [
                    { base64: 'aGk=', mimeType: 'image/png' },
                ],
            },
        ],
        historyEntries: [
            {
                agreementStatus: 'DRAFT',
                data: { $class: 'org.example.hello@1.0.0.Hello', name: 'Draft World' },
                metadata: {
                    values: [{ key: 'actor', value: 'Alice' }],
                },
                $timestamp: '2026-12-24T09:30:00.000Z',
            },
        ],
        attachments: [
            { base64: 'cGRm', mimeType: 'application/pdf' },
        ],
        references: ['https://example.org/reference/1'],
        metadata: {
            values: [{ key: 'lcp.acceptanceRequired', value: 'true' }],
        },
    };

    beforeAll(async () => {
        concertoSerializer = createOfflineProtocolSerializer();

        const spec = JSON.parse(
            fs.readFileSync(path.resolve(__dirname, '../../openapi.json'), 'utf8'),
            (key, value) => (key === '$decorators' ? undefined : value),
        );
        openapiContract = new OpenAPIBackend({
            definition: {
                openapi: spec.openapi,
                info: spec.info,
                paths: {
                    '/agreements': spec.paths['/agreements'],
                    '/agreements/{uri}': spec.paths['/agreements/{uri}'],
                },
                components: spec.components,
            },
            ajvOpts: { useDefaults: false, allErrors: true, formats: { 'date-time': true } },
        });
        await openapiContract.init();
    });

    it('fills missing nested discriminators and HistoryEntry.data JSON scalars without mutating the row', () => {
        const row = JSON.parse(JSON.stringify(untaggedNestedRow));
        const snapshot = JSON.parse(JSON.stringify(untaggedNestedRow));

        const payload = agreementToConcerto(row);

        expect(row).toStrictEqual(snapshot);
        expect(payload.id).toBeUndefined();
        expect(payload.templateHash).toBeUndefined();
        expect(payload).toEqual({
            $class: `${protocol}.Agreement`,
            $identifier: row.uri,
            uri: row.uri,
            data: '{"$class":"org.example.hello@1.0.0.Hello","name":"World"}',
            template: row.template,
            state: '{"$class":"org.example.hello@1.0.0.HelloState","counter":2}',
            agreementStatus: 'SIGNING',
            agreementParties: [
                {
                    $class: `${protocol}.AgreementParty`,
                    partyId: 'party-1',
                    name: 'Alice',
                    signatory: true,
                    address: {
                        $class: `${protocol}.Address`,
                        streetRoad: ['123 Main St'],
                        country: 'US',
                    },
                },
                {
                    $class: `${protocol}.AgreementParty`,
                    partyId: 'party-2',
                    name: 'Bob',
                    signatory: false,
                },
            ],
            signatures: [
                {
                    $class: `${protocol}.Signature`,
                    signatory: {
                        $class: `${protocol}.AgreementParty`,
                        partyId: 'party-1',
                        name: 'Alice',
                        signatory: true,
                        address: {
                            $class: `${protocol}.Address`,
                            streetRoad: ['123 Main St'],
                        },
                    },
                    signedAt: '2026-12-25T10:00:00.000Z',
                    metadata: {
                        $class: `${protocol}.Metadata`,
                        values: [{ $class: `${protocol}.KeyValue`, key: 'ip', value: '203.0.113.10' }],
                    },
                    signatureImage: [
                        { $class: `${protocol}.Blob`, base64: 'aGk=', mimeType: 'image/png' },
                    ],
                },
            ],
            historyEntries: [
                {
                    $class: `${protocol}.HistoryEntry`,
                    agreementStatus: 'DRAFT',
                    data: '{"$class":"org.example.hello@1.0.0.Hello","name":"Draft World"}',
                    metadata: {
                        $class: `${protocol}.Metadata`,
                        values: [{ $class: `${protocol}.KeyValue`, key: 'actor', value: 'Alice' }],
                    },
                    $timestamp: '2026-12-24T09:30:00.000Z',
                },
            ],
            attachments: [
                { $class: `${protocol}.Blob`, base64: 'cGRm', mimeType: 'application/pdf' },
            ],
            references: ['https://example.org/reference/1'],
            metadata: {
                $class: `${protocol}.Metadata`,
                values: [{ $class: `${protocol}.KeyValue`, key: 'lcp.acceptanceRequired', value: 'true' }],
            },
        });

        expect((payload.agreementParties as any[])[1]).not.toHaveProperty('address');

        // Validates against checked-in OpenAPI response schemas without Ajv default injection
        const singleValidation = openapiContract.validateResponse(payload, 'getAgreement', 200);
        expect(singleValidation).toEqual({ valid: true, errors: null });

        const listValidation = openapiContract.validateResponse(
            { items: [payload], total: 1, page: 1, limit: 100, totalPages: 1 },
            'listAgreements',
            200,
        );
        expect(listValidation).toEqual({ valid: true, errors: null });

        // Round-trips through Concerto Serializer with strict validation enabled
        const instance = concertoSerializer.fromJSON(payload, {
            acceptResourcesForRelationships: false,
            validate: true,
            strictQualifiedDateTimes: true,
        });
        expect(concertoSerializer.toJSON(instance)).toMatchObject({
            $class: `${protocol}.Agreement`,
            uri: row.uri,
        });
    });

    it('preserves already-tagged nested concepts by reference and avoids double-encoding string HistoryEntry.data', () => {
        const taggedAddress = { $class: `${protocol}.Address`, streetRoad: ['10 Downing St'] };
        const taggedParty = {
            $class: `${protocol}.AgreementParty`,
            partyId: 'p-1',
            name: 'Clara',
            signatory: true,
            address: taggedAddress,
        };
        const taggedKeyValue = { $class: `${protocol}.KeyValue`, key: 'k', value: 'v' };
        const taggedMetadata = { $class: `${protocol}.Metadata`, values: [taggedKeyValue] };
        const taggedBlob = { $class: `${protocol}.Blob`, base64: 'YWJj', mimeType: 'image/jpeg' };
        const taggedSignature = {
            $class: `${protocol}.Signature`,
            signatory: taggedParty,
            metadata: taggedMetadata,
            signatureImage: [taggedBlob],
        };
        const preSerializedData = '{"$class":"org.example.hello@1.0.0.Hello","name":"AlreadyString"}';
        const taggedHistoryEntry = {
            $class: `${protocol}.HistoryEntry`,
            agreementStatus: 'DRAFT',
            data: preSerializedData,
            metadata: taggedMetadata,
        };
        const taggedParties = [taggedParty];
        const taggedSignatures = [taggedSignature];
        const taggedHistory = [taggedHistoryEntry];
        const taggedAttachments = [taggedBlob];

        const taggedRow: typeof Agreement.$inferSelect = {
            id: 12,
            uri: 'apap://agreements/tagged-12',
            data: preSerializedData,
            template: 'resource:org.accordproject.protocol@1.0.0.Template#hello@1.0.0',
            templateHash: null,
            state: null,
            agreementStatus: 'DRAFT',
            agreementParties: taggedParties,
            signatures: taggedSignatures,
            historyEntries: taggedHistory,
            attachments: taggedAttachments,
            references: null,
            metadata: taggedMetadata,
        };

        const payload = agreementToConcerto(taggedRow);

        expect(payload.agreementParties).toBe(taggedParties);
        expect(payload.signatures).toBe(taggedSignatures);
        expect(payload.historyEntries).toBe(taggedHistory);
        expect((payload.historyEntries as any[])[0].data).toBe(preSerializedData);
        expect(payload.attachments).toBe(taggedAttachments);
        expect(payload.metadata).toBe(taggedMetadata);
        expect('state' in payload).toBe(false);
        expect('references' in payload).toBe(false);
    });

    it('projects untagged children inside already-tagged parents and handles mixed/edge-case values safely', () => {
        const customTaggedParty = {
            $class: 'org.example.custom@1.0.0.CustomParty',
            partyId: 'p-custom',
            name: 'Custom',
            signatory: true,
            address: { streetRoad: ['1 Custom Way'] },
        };
        const partyWithNullAddress: Record<string, unknown> = {
            partyId: 'p-null-addr',
            name: 'NoAddr',
            signatory: false,
            address: null,
        };
        const taggedSignatureWithUntaggedChildren: Record<string, unknown> = {
            $class: `${protocol}.Signature`,
            signatory: { partyId: 'p-sig', name: 'Sig', signatory: true },
            metadata: { $class: `${protocol}.Metadata`, values: [{ key: 'method', value: 'touch' }] },
            signatureImage: [{ base64: 'c2ln', mimeType: 'image/png' }, null],
        };
        const historyWithFalsyAndNullData: Record<string, unknown>[] = [
            {
                $class: `${protocol}.HistoryEntry`,
                agreementStatus: 'DRAFT',
                data: 0,
                metadata: { values: [] },
            },
            {
                agreementStatus: 'SIGNING',
                data: false,
                metadata: null,
            },
            {
                agreementStatus: 'COMPLETED',
                data: null,
            },
        ];

        const row: any = {
            id: 13,
            uri: 'apap://agreements/mixed-13',
            data: '{}',
            template: 'resource:org.accordproject.protocol@1.0.0.Template#hello@1.0.0',
            templateHash: null,
            state: null,
            agreementStatus: 'COMPLETED',
            agreementParties: [customTaggedParty, partyWithNullAddress, 'legacy-primitive'],
            signatures: [taggedSignatureWithUntaggedChildren, null],
            historyEntries: historyWithFalsyAndNullData,
            attachments: 'non-array-attachments',
            references: [],
            metadata: { $class: `${protocol}.Metadata`, values: 'non-array-values' },
        };
        const snapshot = JSON.parse(JSON.stringify(row));

        const payload = agreementToConcerto(row);

        expect(row).toStrictEqual(snapshot);
        expect((payload.agreementParties as any[])[0]).toEqual({
            ...customTaggedParty,
            address: { $class: `${protocol}.Address`, streetRoad: ['1 Custom Way'] },
        });
        expect((payload.agreementParties as any[])[1]).toEqual({
            $class: `${protocol}.AgreementParty`,
            ...partyWithNullAddress,
        });
        expect((payload.agreementParties as any[])[2]).toBe('legacy-primitive');

        expect((payload.signatures as any[])[0]).toEqual({
            $class: `${protocol}.Signature`,
            signatory: {
                $class: `${protocol}.AgreementParty`,
                partyId: 'p-sig',
                name: 'Sig',
                signatory: true,
            },
            metadata: {
                $class: `${protocol}.Metadata`,
                values: [{ $class: `${protocol}.KeyValue`, key: 'method', value: 'touch' }],
            },
            signatureImage: [
                { $class: `${protocol}.Blob`, base64: 'c2ln', mimeType: 'image/png' },
                null,
            ],
        });
        expect((payload.signatures as any[])[1]).toBeNull();

        expect((payload.historyEntries as any[])[0]).toEqual({
            $class: `${protocol}.HistoryEntry`,
            agreementStatus: 'DRAFT',
            data: '0',
            metadata: { $class: `${protocol}.Metadata`, values: [] },
        });
        expect((payload.historyEntries as any[])[1]).toEqual({
            $class: `${protocol}.HistoryEntry`,
            agreementStatus: 'SIGNING',
            data: 'false',
            metadata: null,
        });
        expect((payload.historyEntries as any[])[2]).toEqual({
            $class: `${protocol}.HistoryEntry`,
            agreementStatus: 'COMPLETED',
            data: null,
        });

        expect(payload.attachments).toBe('non-array-attachments');
        expect(payload.metadata).toEqual({ $class: `${protocol}.Metadata`, values: 'non-array-values' });
    });

    it('serves OpenAPI-valid nested discriminators across REST, MCP, and A2A for untagged Agreement rows', async () => {
        const storedRow = JSON.parse(JSON.stringify(untaggedNestedRow));
        const { id: _id, templateHash: _templateHash, ...postBody } = JSON.parse(JSON.stringify(untaggedNestedRow));

        // 1. REST: POST /agreements, GET /agreements/:id, and GET /agreements
        const selectChain: any = {
            insert: () => ({
                values: (insertedVal: Record<string, unknown>) => ({
                    returning: () => Promise.resolve([{ id: 11, ...insertedVal }]),
                }),
            }),
            select: () => selectChain,
            from: () => selectChain,
            where: () => selectChain,
            orderBy: () => selectChain,
            limit: () => selectChain,
            offset: () => Promise.resolve([storedRow]),
            then: (onFulfilled: any, onRejected: any) =>
                Promise.resolve([{ count: 1, ...storedRow }]).then(onFulfilled, onRejected),
        };
        const app = express();
        app.use(express.json());
        app.use((_req, res, next) => {
            res.locals.db = selectChain;
            next();
        });
        app.use('/agreements', agreementsRouter);

        const validateSpy = jest
            .spyOn(agreementService, 'validateAgreementBody')
            .mockResolvedValueOnce({ success: true });
        try {
            const postRes = await request(app).post('/agreements').send(postBody);
            expect(postRes.status).toBe(200);
            expect(openapiContract.validateResponse(postRes.body, 'getAgreement', 200)).toEqual({
                valid: true,
                errors: null,
            });
        } finally {
            validateSpy.mockRestore();
        }

        const getSingleRes = await request(app).get('/agreements/11');
        expect(getSingleRes.status).toBe(200);
        expect(openapiContract.validateResponse(getSingleRes.body, 'getAgreement', 200)).toEqual({
            valid: true,
            errors: null,
        });

        const getListRes = await request(app).get('/agreements');
        expect(getListRes.status).toBe(200);
        expect(openapiContract.validateResponse(getListRes.body, 'listAgreements', 200)).toEqual({
            valid: true,
            errors: null,
        });

        // 2. MCP: apap://agreements, apap://agreements{?limit,offset}, apap://agreements/{id}, and getAgreement tool
        const mcpServer = getServer(createLegacyPolicyContext(selectChain));
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const mcpClient = new Client({ name: 'serialization-test-client', version: '1.0.0' });
        await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
        try {
            const collectionResult = await mcpClient.readResource({ uri: 'apap://agreements' });
            const collectionItem = JSON.parse((collectionResult.contents[0] as { text: string }).text);
            expect(openapiContract.validateResponse(collectionItem, 'getAgreement', 200)).toEqual({
                valid: true,
                errors: null,
            });

            const pagedResult = await mcpClient.readResource({ uri: 'apap://agreements?limit=10&offset=0' });
            const pagedItem = JSON.parse((pagedResult.contents[0] as { text: string }).text);
            expect(openapiContract.validateResponse(pagedItem, 'getAgreement', 200)).toEqual({
                valid: true,
                errors: null,
            });

            const resourceResult = await mcpClient.readResource({ uri: 'apap://agreements/11' });
            const resourcePayload = JSON.parse((resourceResult.contents[0] as { text: string }).text);
            expect(openapiContract.validateResponse(resourcePayload, 'getAgreement', 200)).toEqual({
                valid: true,
                errors: null,
            });

            const toolResult = await mcpClient.callTool({
                name: 'getAgreement',
                arguments: { agreementId: '11' },
            });
            const toolPayload = JSON.parse(((toolResult.content as any[])[0] as { text: string }).text);
            expect(openapiContract.validateResponse(toolPayload, 'getAgreement', 200)).toEqual({
                valid: true,
                errors: null,
            });
        } finally {
            await Promise.all([mcpClient.close(), mcpServer.close()]);
        }

        // 3. A2A: get-agreement and list-agreements skills
        const a2aService = new ApapA2AService({
            getAgreementById: async () => storedRow,
            listAgreements: async () => [storedRow],
        } as any);
        const a2aCtx = createPolicyContext(
            {} as any,
            new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], ['apap:agreements:read'], {}),
        );

        const a2aSingle = await a2aService.execute(a2aCtx, { skillId: 'get-agreement', input: { id: 11 } });
        expect(openapiContract.validateResponse(a2aSingle.result, 'getAgreement', 200)).toEqual({
            valid: true,
            errors: null,
        });

        const a2aList = await a2aService.execute(a2aCtx, { skillId: 'list-agreements', input: {} });
        expect(
            openapiContract.validateResponse(
                { items: a2aList.result, total: 1, page: 1, limit: 100, totalPages: 1 },
                'listAgreements',
                200,
            ),
        ).toEqual({
            valid: true,
            errors: null,
        });
    });
});
