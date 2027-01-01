import { jest } from '@jest/globals';
import {
    listAgreements,
    listAgreementsWithHasMore,
    listAgreementsPaged,
    getAgreementById,
    getAgreementByUri,
    convertAgreement,
    createAgreementDrafter,
    triggerAgreement,
    assertAgreementRecordMutable,
    templateUriFromReference,
    normalizeAgreementTemplateReference,
    templateUriCandidates,
} from './agreementService';
import {
    AgreementConversionError,
    AgreementNotFoundError,
    AgreementNotTriggerableError,
    AgreementRecordImmutableError,
    AgreementTemplateBindingImmutableError,
    AgreementStatusTransitionError,
    AgreementTriggerError,
    InvalidPayloadError,
    ServiceError,
    TemplateNotFoundError,
    TemplateNotTriggerableError,
} from './errors';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';
import { templateFromDatabase } from '../handlers/templatebuilder';
import * as concertoValidationModule from '../handlers/concertovalidation';
import { DevelopmentPrincipal } from '../auth/types';
import { createPolicyContext, registerAuthorizationPolicy } from './policy';

// convertAgreement pulls in the real template engine and templatebuilder
// utility; mock both so the service can be exercised without a real
// Postgres or a real .cta archive.
jest.mock('../handlers/templatebuilder', () => ({
    templateFromDatabase: jest.fn(),
}));
jest.mock('@accordproject/template-engine', () => ({
    TemplateArchiveProcessor: jest.fn(),
}));

// Same Drizzle-mock pattern as templateService.test.ts (see slice 1). The
// service touches only the fluent select/from/where/limit(/offset) chain,
// so a shared mock shape is enough. Both `.limit(N).offset(M)` (paged list)
// and `.limit(1)` (single-row lookup) resolve via the top-level `then`.
function createMockDb() {
    const mock: any = {
        _returnValue: [] as any[],
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
    };
    mock.then = function (onFulfilled: any, onRejected: any) {
        return Promise.resolve(this._returnValue).then(onFulfilled, onRejected);
    };
    mock._setReturn = (val: any[]) => { mock._returnValue = val; };
    return mock;
}

function context<T>(db: T) {
    return createPolicyContext(db as any, new DevelopmentPrincipal());
}

function agreementRow(id: number, overrides: Record<string, unknown> = {}): any {
    return {
        id,
        uri: `apap://agreements/${id}`,
        data: {},
        template: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
        state: null,
        agreementStatus: 'DRAFT',
        agreementParties: null,
        signatures: null,
        historyEntries: null,
        attachments: null,
        references: null,
        metadata: null,
        ...overrides,
    };
}

describe('normalizeAgreementTemplateReference', () => {
    const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';

    it('percent-encodes a bare ap:// URI, including its fragment, and unwraps back to it', () => {
        const bare = 'ap://latedeliveryandpenalty@1.0.0#abc123';
        const stored = normalizeAgreementTemplateReference(bare);
        expect(stored).toBe(prefix + encodeURIComponent(bare));
        expect(templateUriFromReference(stored)).toBe(bare);
    });

    it('percent-encodes a bare https URL and unwraps back to it', () => {
        const bare = 'https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta';
        const stored = normalizeAgreementTemplateReference(bare);
        expect(stored).toBe(prefix + encodeURIComponent(bare));
        expect(templateUriFromReference(stored)).toBe(bare);
    });

    it('wraps uppercase and mixed-case scheme URIs exactly like lowercase ones (RFC 3986 §3.1)', () => {
        const uppercase = 'HTTPS://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta';
        const stored = normalizeAgreementTemplateReference(uppercase);
        expect(stored).toBe(prefix + encodeURIComponent(uppercase));
        expect(templateUriFromReference(stored)).toBe(uppercase);

        const mixed = 'HtTpS://example.com/a.cta';
        expect(normalizeAgreementTemplateReference(mixed)).toBe(prefix + encodeURIComponent(mixed));

        const ap = 'AP://latedeliveryandpenalty@1.0.0#abc123';
        expect(normalizeAgreementTemplateReference(ap)).toBe(prefix + encodeURIComponent(ap));
    });

    it('leaves a resource relationship unchanged, encoded or not', () => {
        const unencoded = prefix + 'ap://latedeliveryandpenalty@1.0.0#abc123';
        const encoded = prefix + encodeURIComponent('https://example.com/a.cta');
        expect(normalizeAgreementTemplateReference(unencoded)).toBe(unencoded);
        expect(normalizeAgreementTemplateReference(encoded)).toBe(encoded);
    });

    it('does not wrap an unrelated scheme, in any case spelling', () => {
        const ftp = 'ftp://example.com/archive.cta';
        expect(normalizeAgreementTemplateReference(ftp)).toBe(ftp);

        const ftpUpper = 'FTP://example.com/archive.cta';
        expect(normalizeAgreementTemplateReference(ftpUpper)).toBe(ftpUpper);
    });
});

describe('templateUriFromReference', () => {
    it('passes a plain template URI through unchanged', () => {
        expect(templateUriFromReference('demo://template/late-delivery')).toBe('demo://template/late-delivery');
        expect(templateUriFromReference(null)).toBeNull();
    });

    it('extracts an unencoded relationship identifier', () => {
        expect(templateUriFromReference('resource:org.accordproject.protocol@1.0.0.Template#demo://template/x'))
            .toBe('demo://template/x');
    });

    it('decodes a percent-encoded relationship identifier', () => {
        // Concerto validates this form too; looking it up verbatim found no
        // template, so every trigger on such an agreement failed.
        expect(templateUriFromReference(
            'resource:org.accordproject.protocol@1.0.0.Template#demo%3A%2F%2Ftemplate%2Flate-delivery',
        )).toBe('demo://template/late-delivery');
    });

    it('keeps an identifier containing a literal % that is not an escape', () => {
        expect(templateUriFromReference('resource:ns.Template#https://x.org/100%-done'))
            .toBe('https://x.org/100%-done');
    });

    it('keeps a # inside the identifier', () => {
        expect(templateUriFromReference('resource:ns.Template#https://x.org/t#frag'))
            .toBe('https://x.org/t#frag');
    });
});

describe('templateUriCandidates', () => {
    const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';

    it('returns full and stripped forms for resource-prefixed Template URIs (README / export-template.js)', () => {
        expect(templateUriCandidates(`${prefix}dan2`)).toEqual([
            `${prefix}dan2`,
            'dan2',
        ]);
        expect(templateUriCandidates(`${prefix}latedeliveryandpenalty-typescript`)).toEqual([
            `${prefix}latedeliveryandpenalty-typescript`,
            'latedeliveryandpenalty-typescript',
        ]);
    });

    it('covers bare, unencoded, encodeURIComponent, and encodeURI forms for bare escaped URIs', () => {
        const bare = 'https://example.org/a%20b.cta?x=a%2Fb';
        expect(templateUriCandidates(bare)).toEqual([
            bare,
            `${prefix}${bare}`,
            `${prefix}${encodeURIComponent(bare)}`,
            `${prefix}${encodeURI(bare)}`,
        ]);
    });

    it('covers encoded and unencoded fragments when a resource reference contains special characters', () => {
        expect(templateUriCandidates(`${prefix}my%20tpl`)).toEqual([
            `${prefix}my%20tpl`,
            'my tpl',
            `${prefix}my tpl`,
        ]);
        expect(templateUriCandidates(`${prefix}my tpl`)).toEqual([
            `${prefix}my tpl`,
            'my tpl',
            `${prefix}my%20tpl`,
        ]);
    });

    it('handles literal %, missing fragment, and empty/null values without throwing', () => {
        expect(templateUriCandidates('resource:ns.Template#https://x.org/100%-done')).toContain(
            'https://x.org/100%-done',
        );
        expect(templateUriCandidates('resource:ns.Template')).toEqual(['resource:ns.Template']);
        expect(templateUriCandidates('')).toEqual([]);
        expect(templateUriCandidates(null)).toEqual([]);
        expect(templateUriCandidates(undefined)).toEqual([]);
    });
});

describe('agreementService', () => {
    let db: ReturnType<typeof createMockDb>;

    beforeEach(() => {
        db = createMockDb();
    });

    describe('listAgreements', () => {
        it('returns all agreements from the database', async () => {
            const rows = [agreementRow(1), agreementRow(2)];
            db._setReturn(rows);

            const result = await listAgreements(context(db));
            expect(result).toEqual(rows);
            expect(result).toHaveLength(2);
        });

        it('clamps limit to 100 when caller requests more', async () => {
            db._setReturn([]);
            await listAgreements(context(db), { limit: 500 });
            expect(db.limit).toHaveBeenCalledWith(100);
        });

        it('clamps limit to at least 1 when caller requests less', async () => {
            db._setReturn([]);
            await listAgreements(context(db), { limit: 0 });
            expect(db.limit).toHaveBeenCalledWith(1);
        });

        it('clamps offset to at least 0 when caller passes negative', async () => {
            db._setReturn([]);
            await listAgreements(context(db), { offset: -5 });
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('defaults to limit=100 and offset=0 when no opts provided', async () => {
            db._setReturn([]);
            await listAgreements(context(db));
            expect(db.limit).toHaveBeenCalledWith(100);
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('returns an empty array when no agreements exist', async () => {
            db._setReturn([]);

            const result = await listAgreements(context(db));
            expect(result).toEqual([]);
        });
    });

    describe('listAgreementsWithHasMore', () => {
        it('returns hasMore: false when fewer than limit rows exist', async () => {
            const rows = [agreementRow(1)];
            db._setReturn(rows);

            const result = await listAgreementsWithHasMore(context(db), { limit: 10, offset: 0 });
            expect(result).toEqual({ items: rows, hasMore: false });
        });

        it('returns hasMore: false when row count equals limit (exact multiple)', async () => {
            const rows = [agreementRow(1), agreementRow(2)];
            db._setReturn(rows);

            const result = await listAgreementsWithHasMore(context(db), { limit: 2, offset: 0 });
            expect(result).toEqual({ items: rows, hasMore: false });
        });

        it('returns hasMore: true and slices off the lookahead row when count exceeds limit', async () => {
            const rows = [agreementRow(1), agreementRow(2), agreementRow(3)];
            db._setReturn(rows);

            const result = await listAgreementsWithHasMore(context(db), { limit: 2, offset: 0 });
            expect(result.hasMore).toBe(true);
            expect(result.items).toEqual(rows.slice(0, 2));
            expect(result.nextOffset).toBe(2);
        });

        it('uses the clamped page size and offset for nextOffset', async () => {
            db._setReturn(Array.from({ length: 101 }, (_, i) => agreementRow(i + 1)));

            const result = await listAgreementsWithHasMore(context(db), { limit: 1000, offset: -5 });
            expect(result.items).toHaveLength(100);
            expect(result.nextOffset).toBe(100);
        });

        it('clamps limit to [1, 100] with +1 lookahead and clamps negative offset to 0', async () => {
            db._setReturn([]);

            await listAgreementsWithHasMore(context(db), { limit: 500, offset: -5 });
            expect(db.limit).toHaveBeenCalledWith(101);
            expect(db.offset).toHaveBeenCalledWith(0);

            await listAgreementsWithHasMore(context(db), { limit: 0 });
            expect(db.limit).toHaveBeenCalledWith(2);

            await listAgreementsWithHasMore(context(db));
            expect(db.limit).toHaveBeenCalledWith(101);
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('orders rows deterministically via orderBy', async () => {
            db._setReturn([]);
            await listAgreementsWithHasMore(context(db), { limit: 10, offset: 0 });
            expect(db.orderBy).toHaveBeenCalled();
        });

        it('authorizes agreements:list on agreement-collection before querying', async () => {
            const denied = new ServiceError('INSUFFICIENT_SCOPE', 403, 'Denied');
            const authorize = jest.fn(async () => { throw denied; });
            const restore = registerAuthorizationPolicy({ authorize });
            const ctx = context(db);
            try {
                await expect(listAgreementsWithHasMore(ctx, { limit: 5 })).rejects.toBe(denied);
                expect(authorize).toHaveBeenCalledWith(
                    ctx,
                    'agreements:list',
                    { type: 'agreement-collection' },
                );
                expect(db.select).not.toHaveBeenCalled();
            } finally {
                restore();
            }
        });
    });

    describe('getAgreementById', () => {
        it('returns the agreement when it exists', async () => {
            const row = agreementRow(5, { agreementStatus: 'SIGNING' });
            db._setReturn([row]);

            const result = await getAgreementById(context(db), 5);
            expect(result).toEqual(row);
            expect(db.select).toHaveBeenCalled();
        });

        it('throws AgreementNotFoundError when the id does not exist', async () => {
            db._setReturn([]);

            await expect(getAgreementById(context(db), 999)).rejects.toThrow(AgreementNotFoundError);
            await expect(getAgreementById(context(db), 999)).rejects.toMatchObject({
                code: 'AGREEMENT_NOT_FOUND',
                statusCode: 404,
            });
        });
    });

    describe('getAgreementByUri', () => {
        it('returns the agreement when the URI matches', async () => {
            const row = agreementRow(2, { uri: 'apap://agreements/2' });
            db._setReturn([row]);

            const result = await getAgreementByUri(context(db), 'apap://agreements/2');
            expect(result).toEqual(row);
        });

        it('throws AgreementNotFoundError when the URI does not match', async () => {
            db._setReturn([]);

            await expect(
                getAgreementByUri(context(db), 'apap://agreements/ghost'),
            ).rejects.toThrow(AgreementNotFoundError);
        });
    });

    // convertAgreement goes through resolveAgreementRuntime, which fires two
    // db.select() chains (agreement lookup, then template lookup). The shared
    // mock returns _returnValue on every terminal, so per-test we assemble a
    // narrower mock whose .limit() resolves to a queued list of results.
    describe('convertAgreement', () => {
        function twoCallDb(firstResult: any[], secondResult: any[]): any {
            const limitMock = jest.fn<any>()
                .mockResolvedValueOnce(firstResult)
                .mockResolvedValueOnce(secondResult);
            const mock: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                limit: limitMock,
            };
            return mock;
        }

        beforeEach(() => {
            jest.clearAllMocks();
        });

        it('returns the drafted text when agreement + template resolve cleanly', async () => {
            const agreementData = { $class: 'foo', bar: 1 };
            const agreement = agreementRow(1, { data: agreementData });
            const template = { uri: 'https://templates.accordproject.org/foo@0.1.0.cta' };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const { TemplateArchiveProcessor } = require('@accordproject/template-engine');
            const draftMock = jest.fn<any>().mockResolvedValue('<html>drafted</html>');
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            const result = await convertAgreement(context(convertDb), 1, 'html');

            expect(result).toBe('<html>drafted</html>');
            expect(draftMock).toHaveBeenCalledWith(agreementData, 'html', {}, undefined);
            expect(templateBuilder.templateFromDatabase).toHaveBeenCalledWith(template);
        });

        it('binds the engine `now` to the supplied currentTime so renders can be reproduced', async () => {
            const agreementData = { $class: 'foo', bar: 1 };
            const agreement = agreementRow(1, { data: agreementData });
            const template = { uri: 'https://templates.accordproject.org/foo@0.1.0.cta' };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const { TemplateArchiveProcessor } = require('@accordproject/template-engine');
            const draftMock = jest.fn<any>().mockResolvedValue('pinned');
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            await convertAgreement(context(convertDb), 1, 'markdown', '2000-01-01T00:00:00.000Z');

            expect(draftMock).toHaveBeenCalledWith(agreementData, 'markdown', {}, '2000-01-01T00:00:00.000Z');
        });

        it('strips the resource:{ns}#{uri} prefix before looking up the template', async () => {
            // Agreements can reference their template via a Concerto resource:
            // URI form, resolveAgreementRuntime slices the fragment off before
            // querying Template.uri. Pin the branch with a dedicated test.
            const agreementData = { bar: 1 };
            const agreement = agreementRow(1, {
                data: agreementData,
                template: 'resource:org.accordproject.protocol@1.0.0.Template#https://templates.accordproject.org/foo@0.1.0.cta',
                templateHash: null,
            });
            const template = { uri: 'https://templates.accordproject.org/foo@0.1.0.cta' };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const { TemplateArchiveProcessor } = require('@accordproject/template-engine');
            const draftMock = jest.fn<any>().mockResolvedValue('drafted');
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            await expect(convertAgreement(context(convertDb), 1, 'html')).resolves.toBe('drafted');
            // The template query matches the stripped URI alongside the full relationship.
            expect(templateBuilder.templateFromDatabase).toHaveBeenCalledWith(template);
        });

        it('resolves a template stored with its full resource:{ns}#{name} URI (README / export-template.js)', async () => {
            const { PgDialect } = require('drizzle-orm/pg-core');
            const dialect = new PgDialect();
            const prefixedUri = 'resource:org.accordproject.protocol@1.0.0.Template#latedeliveryandpenalty-typescript';
            const agreement = agreementRow(1, {
                data: { bar: 1 },
                template: prefixedUri,
                templateHash: null,
            });
            const template = { id: 7, uri: prefixedUri, hash: null as string | null };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const { TemplateArchiveProcessor } = require('@accordproject/template-engine');
            const draftMock = jest.fn<any>().mockResolvedValue('drafted-resource-template');
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            await expect(convertAgreement(context(convertDb), 1, 'html')).resolves.toBe('drafted-resource-template');
            expect(templateBuilder.templateFromDatabase).toHaveBeenCalledWith(template);

            const compiled = dialect.sqlToQuery(convertDb.where.mock.calls[1][0]);
            expect(compiled.params).toEqual([
                prefixedUri,
                'latedeliveryandpenalty-typescript',
            ]);
        });

        it('prefers the exact matching Template.uri when both prefixed and bare rows exist', async () => {
            const prefixedUri = 'resource:org.accordproject.protocol@1.0.0.Template#dan2';
            const agreement = agreementRow(1, {
                data: { bar: 1 },
                template: prefixedUri,
                templateHash: null,
            });
            const bareRow = { id: 1, uri: 'dan2' };
            const exactRow = { id: 2, uri: prefixedUri };
            const convertDb = twoCallDb([agreement], [bareRow, exactRow]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const { TemplateArchiveProcessor } = require('@accordproject/template-engine');
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: jest.fn<any>().mockResolvedValue('ok') }));

            await expect(convertAgreement(context(convertDb), 1, 'html')).resolves.toBe('ok');
            expect(templateBuilder.templateFromDatabase).toHaveBeenCalledWith(exactRow);
        });

        it('throws TemplateNotFoundError without querying Template when template reference is empty', async () => {
            const agreement = agreementRow(1, { template: '', templateHash: null });
            const convertDb = twoCallDb([agreement], []);

            await expect(convertAgreement(context(convertDb), 1, 'html')).rejects.toThrow(
                TemplateNotFoundError,
            );
            expect(convertDb.select).toHaveBeenCalledTimes(1);
        });

        it('throws TemplateNotFoundError when the referenced template is missing', async () => {
            const agreement = agreementRow(1);
            const convertDb = twoCallDb([agreement], []);

            await expect(convertAgreement(context(convertDb), 1, 'html')).rejects.toThrow(
                TemplateNotFoundError,
            );
        });

        it('throws TemplateNotFoundError when the cached templateHash has no matching template', async () => {
            // Cached agreements resolve by Template.hash instead of Template.uri.
            // Pin that branch: agreement has templateHash set, hash lookup is empty.
            const agreement = agreementRow(1, { templateHash: 'a'.repeat(64) });
            const convertDb = twoCallDb([agreement], []);

            let caught: unknown;
            try {
                await convertAgreement(context(convertDb), 1, 'html');
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(TemplateNotFoundError);
            expect(caught).toMatchObject({
                code: 'TEMPLATE_NOT_FOUND',
                statusCode: 404,
            });
        });
        it('throws AgreementNotFoundError when the agreement itself is missing', async () => {
            const convertDb = twoCallDb([], []);

            await expect(convertAgreement(context(convertDb), 999, 'html')).rejects.toThrow(
                AgreementNotFoundError,
            );
        });

        it('wraps template-engine draft failures as AgreementConversionError', async () => {
            const agreement = agreementRow(1);
            const template = { uri: 'https://templates.accordproject.org/foo@0.1.0.cta' };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const { TemplateArchiveProcessor } = require('@accordproject/template-engine');
            const draftMock = jest.fn<any>().mockRejectedValue(new Error('render blew up'));
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            const { AgreementConversionError } = require('./errors');
            let caught: unknown;
            try {
                await convertAgreement(context(convertDb), 1, 'markdown');
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(AgreementConversionError);
            expect(caught).toMatchObject({ code: 'AGREEMENT_CONVERSION_FAILED' });
        });

        it.each(['pdf', 'plaintext', 'ciceromark', 'HTML', '', 'toString'])(
            'rejects unsupported format %j with InvalidPayloadError before querying the database',
            async (format) => {
                const db = createMockDb();

                let caught: unknown;
                try {
                    await convertAgreement(context(db), 1, format);
                } catch (err) {
                    caught = err;
                }

                expect(caught).toBeInstanceOf(InvalidPayloadError);
                expect(caught).toMatchObject({
                    code: 'INVALID_PAYLOAD',
                    statusCode: 400,
                    details: {
                        format,
                        supportedFormats: ['html', 'markdown'],
                    },
                });
                expect(db.select).not.toHaveBeenCalled();
            },
        );

        it('parses JSON-string agreement.data into an object before calling processor.draft', async () => {
            const agreementData = { $class: 'org.example.TemplateModel', clauseId: 'c1', price: 10 };
            const agreement = agreementRow(1, { data: JSON.stringify(agreementData) });
            const template = { uri: 'https://templates.accordproject.org/foo@0.1.0.cta' };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const draftMock = jest.fn<any>().mockResolvedValue('<html>ok</html>');
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            const result = await convertAgreement(context(convertDb), 1, 'html');

            expect(result).toBe('<html>ok</html>');
            expect(draftMock).toHaveBeenCalledWith(agreementData, 'html', {}, undefined);
        });

        it.each([
            ['not-valid-json', 'Invalid JSON string for Agreement.data'],
            ['', 'Invalid JSON string for Agreement.data'],
            ['null', 'Agreement.data must deserialize to a JSON object'],
            ['123', 'Agreement.data must deserialize to a JSON object'],
            ['[]', 'Agreement.data must deserialize to a JSON object'],
            [JSON.stringify(JSON.stringify({ $class: 'foo' })), 'Agreement.data must deserialize to a JSON object'],
        ])('wraps invalid serialized data %j as AgreementConversionError without calling draft', async (rawData, expectedReason) => {
            const agreement = agreementRow(1, { data: rawData });
            const template = { uri: 'https://templates.accordproject.org/foo@0.1.0.cta' };
            const convertDb = twoCallDb([agreement], [template]);

            const templateBuilder = require('../handlers/templatebuilder');
            templateBuilder.templateFromDatabase.mockResolvedValue({} as any);

            const draftMock = jest.fn<any>();
            (TemplateArchiveProcessor as any).mockImplementation(() => ({ draft: draftMock }));

            let caught: unknown;
            try {
                await convertAgreement(context(convertDb), 1, 'html');
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(AgreementConversionError);
            expect(caught).toMatchObject({
                code: 'AGREEMENT_CONVERSION_FAILED',
                message: expect.stringContaining(expectedReason),
            });
            expect(draftMock).not.toHaveBeenCalled();
        });
    });

    describe('assertAgreementRecordMutable', () => {
        const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';
        const template = `${prefix}test://templates/a`;
        const templateHash = 'a'.repeat(64);

        // POST stores nested concepts as the client sent them, often without `$class`.
        // PUT stores Concerto's toJSON(), which adds `$class` to every nested concept.
        const metadataClass = 'org.accordproject.protocol@1.0.0.Metadata';
        const keyValueClass = 'org.accordproject.protocol@1.0.0.KeyValue';
        const untaggedMetadata = { values: [{ key: 'k', value: 'v' }] };
        const taggedMetadata = { $class: metadataClass, values: [{ $class: keyValueClass, key: 'k', value: 'v' }] };

        it('allows COMPLETED -> SUPERSEDED when the stored metadata has no nested $class', () => {
            const existing = agreementRow(1, { agreementStatus: 'COMPLETED', metadata: untaggedMetadata });
            expect(() => assertAgreementRecordMutable(existing, {
                agreementStatus: 'SUPERSEDED',
                metadata: taggedMetadata,
            })).not.toThrow();
        });

        it('still rejects a changed value when only the update carries nested $class', () => {
            const existing = agreementRow(1, { agreementStatus: 'COMPLETED', metadata: untaggedMetadata });
            expect(() => assertAgreementRecordMutable(existing, {
                metadata: { $class: metadataClass, values: [{ $class: keyValueClass, key: 'k', value: 'changed' }] },
            })).toThrow(AgreementRecordImmutableError);
        });

        it('still compares a nested $class that is stored', () => {
            const existing = agreementRow(1, { agreementStatus: 'COMPLETED', metadata: taggedMetadata });
            expect(() => assertAgreementRecordMutable(existing, { metadata: untaggedMetadata }))
                .toThrow(AgreementRecordImmutableError);
            expect(() => assertAgreementRecordMutable(existing, {
                metadata: { ...taggedMetadata, $class: 'org.example@1.0.0.OtherMetadata' },
            })).toThrow(AgreementRecordImmutableError);
        });

        it.each(['DRAFT', 'SIGNING'] as const)('rejects changing a cached template in %s', (agreementStatus) => {
            const existing = agreementRow(1, { agreementStatus, template, templateHash });
            expect(() => assertAgreementRecordMutable(existing, { template: `${prefix}test://templates/b` }))
                .toThrow(AgreementTemplateBindingImmutableError);
        });

        it.each([
            { template },
            { template: `${prefix}${encodeURIComponent('test://templates/a')}` },
            { data: { price: 20 } },
        ])('allows a cached agreement update with %j', (updates) => {
            const existing = agreementRow(1, { agreementStatus: 'DRAFT', template, templateHash });
            expect(() => assertAgreementRecordMutable(existing, updates)).not.toThrow();
        });

        it('allows a draft without a cached hash to change its template', () => {
            const existing = agreementRow(1, { agreementStatus: 'DRAFT', template, templateHash: null });
            expect(() => assertAgreementRecordMutable(existing, { template: `${prefix}test://templates/b` }))
                .not.toThrow();
        });

        it.each([null, undefined])('rejects changing an uncached SIGNING template with hash %s', (hash) => {
            const existing = agreementRow(1, { agreementStatus: 'SIGNING', template, templateHash: hash as any });
            expect(() => assertAgreementRecordMutable(existing, { template: `${prefix}test://templates/b` }))
                .toThrow(AgreementRecordImmutableError);
        });

        it.each([
            `${prefix}${encodeURIComponent('test://templates/a%2Fb')}`,
            `${prefix}test://templates/a%252Fb`,
        ])('allows equivalent SIGNING template reference %s', (reference) => {
            const existing = agreementRow(1, { agreementStatus: 'SIGNING', template: `${prefix}${encodeURIComponent('test://templates/a%2Fb')}`, templateHash: null });
            expect(() => assertAgreementRecordMutable(existing, { template: reference, signatures: [{ signatory: 'party-1' }] })).not.toThrow();
        });

        it('rejects a distinct URI escape when signing', () => {
            const existing = agreementRow(1, { agreementStatus: 'SIGNING', template: `${prefix}${encodeURIComponent('test://templates/a%2Fb')}`, templateHash: null });
            expect(() => assertAgreementRecordMutable(existing, { template: `${prefix}${encodeURIComponent('test://templates/a/b')}` }))
                .toThrow(AgreementRecordImmutableError);
        });

        it('allows changing data and signatures while status is DRAFT', () => {
            const existing = agreementRow(1, { agreementStatus: 'DRAFT', data: { price: 10 }, signatures: [] });

            expect(() =>
                assertAgreementRecordMutable(existing, {
                    data: { price: 20 },
                    signatures: [{ signatory: 'party-1' }],
                }),
            ).not.toThrow();
        });

        it('rejects changing data once status is SIGNING', () => {
            const existing = agreementRow(1, { agreementStatus: 'SIGNING', data: { price: 10 } });

            let caught: unknown;
            try {
                assertAgreementRecordMutable(existing, { data: { price: 20 } });
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(AgreementRecordImmutableError);
            expect(caught).toMatchObject({
                code: 'AGREEMENT_RECORD_IMMUTABLE',
                statusCode: 409,
                details: { field: 'data', status: 'SIGNING' },
            });
        });

        it('still allows signatures/agreementParties to change while SIGNING (only data is frozen)', () => {
            const existing = agreementRow(1, {
                agreementStatus: 'SIGNING',
                data: { price: 10 },
                signatures: [],
            });

            expect(() =>
                assertAgreementRecordMutable(existing, {
                    signatures: [{ signatory: 'party-1' }],
                    agreementParties: [{ name: 'party-1', signatory: true }],
                }),
            ).not.toThrow();
        });

        it('allows a no-op resend of the same data while SIGNING, regardless of key order', () => {
            const existing = agreementRow(1, {
                agreementStatus: 'SIGNING',
                data: { price: 10, currency: 'USD' },
            });

            expect(() =>
                assertAgreementRecordMutable(existing, { data: { currency: 'USD', price: 10 } }),
            ).not.toThrow();
        });

        it.each(['COMPLETED', 'SUPERSEDED'])(
            'rejects changing data once status is %s',
            (agreementStatus) => {
                const existing = agreementRow(1, { agreementStatus, data: { price: 10 } });

                let caught: unknown;
                try {
                    assertAgreementRecordMutable(existing, { data: { price: 20 } });
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(AgreementRecordImmutableError);
                expect(caught).toMatchObject({
                    code: 'AGREEMENT_RECORD_IMMUTABLE',
                    statusCode: 409,
                    details: { field: 'data' },
                });
            },
        );

        it.each(['signatures', 'agreementParties', 'attachments', 'historyEntries', 'references', 'metadata'])(
            'rejects changing %s once COMPLETED',
            (field) => {
                const existing = agreementRow(1, { agreementStatus: 'COMPLETED', [field]: [{ old: true }] });

                let caught: unknown;
                try {
                    assertAgreementRecordMutable(existing, { [field]: [{ new: true }] });
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(AgreementRecordImmutableError);
                expect(caught).toMatchObject({ details: { field } });
            },
        );

        it('allows a no-op resend of the same data once COMPLETED, regardless of key order', () => {
            const existing = agreementRow(1, {
                agreementStatus: 'COMPLETED',
                data: { price: 10, currency: 'USD' },
            });

            expect(() =>
                assertAgreementRecordMutable(existing, { data: { currency: 'USD', price: 10 } }),
            ).not.toThrow();
        });

        it('allows serializer metadata and equivalent template encodings on a frozen row', () => {
            const uri = 'https://example.org/a%2Fb.cta';
            const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';
            const existing = agreementRow(1, {
                agreementStatus: 'COMPLETED',
                template: prefix + encodeURIComponent(uri),
            });
            expect(() => assertAgreementRecordMutable(existing, {
                $class: 'org.accordproject.protocol@1.0.0.Agreement',
                $identifier: existing.uri,
                template: prefix + encodeURI(uri),
            })).not.toThrow();
        });

        it.each(['https://example.org/a/b.cta', 'https://example.org/other.cta'])(
            'still rejects a different template URI on a frozen row: %s',
            (uri) => {
                const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';
                const existing = agreementRow(1, {
                    agreementStatus: 'COMPLETED',
                    template: prefix + encodeURIComponent('https://example.org/a%2Fb.cta'),
                });
                expect(() => assertAgreementRecordMutable(existing, {
                    template: prefix + encodeURI(uri),
                })).toThrow(AgreementRecordImmutableError);
            },
        );

        it('still allows agreementStatus to transition once COMPLETED (e.g. -> SUPERSEDED)', () => {
            const existing = agreementRow(1, { agreementStatus: 'COMPLETED', data: { price: 10 } });

            expect(() =>
                assertAgreementRecordMutable(existing, { agreementStatus: 'SUPERSEDED' }),
            ).not.toThrow();
        });

        it('still allows state updates once COMPLETED (trigger-driven)', () => {
            const existing = agreementRow(1, { agreementStatus: 'COMPLETED', data: { price: 10 }, state: null });

            expect(() =>
                assertAgreementRecordMutable(existing, { state: { step: 1 } }),
            ).not.toThrow();
        });

        // The freeze only holds if agreementStatus itself can't move
        // backward -- otherwise a client unlocks a frozen record in two
        // requests: revert agreementStatus, then edit the now-reopened
        // record.
        describe('agreementStatus cannot move backward (reopens the freeze otherwise)', () => {
            it.each([
                ['COMPLETED', 'DRAFT'],
                ['COMPLETED', 'SIGNING'],
                ['SUPERSEDED', 'COMPLETED'],
                ['SUPERSEDED', 'DRAFT'],
                ['SIGNING', 'DRAFT'],
            ] as const)('rejects %s -> %s as a downgrade', (from, to) => {
                const existing = agreementRow(1, { agreementStatus: from, data: { price: 10 } });

                let caught: unknown;
                try {
                    assertAgreementRecordMutable(existing, { agreementStatus: to });
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(AgreementStatusTransitionError);
                expect(caught).toMatchObject({
                    code: 'AGREEMENT_STATUS_TRANSITION_INVALID',
                    statusCode: 409,
                    details: { from, to },
                });
            });

            it('a downgrade attempt is rejected even bundled with a data change -- the record stays frozen', () => {
                // The two-request exploit relies on the revert succeeding on
                // its own. Confirms it's rejected outright, not merely
                // deferred to the data check.
                const existing = agreementRow(1, { agreementStatus: 'COMPLETED', data: { price: 10 } });

                let caught: unknown;
                try {
                    assertAgreementRecordMutable(existing, {
                        agreementStatus: 'DRAFT',
                        data: { price: 999 },
                    });
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(AgreementStatusTransitionError);
            });

            it.each([
                ['DRAFT', 'SIGNING'],
                ['SIGNING', 'COMPLETED'],
                ['COMPLETED', 'SUPERSEDED'],
                ['DRAFT', 'COMPLETED'],
            ] as const)('still allows the forward transition %s -> %s', (from, to) => {
                const existing = agreementRow(1, { agreementStatus: from, data: { price: 10 } });

                expect(() =>
                    assertAgreementRecordMutable(existing, { agreementStatus: to }),
                ).not.toThrow();
            });

            it('a same-status resend is not treated as a transition at all', () => {
                const existing = agreementRow(1, { agreementStatus: 'COMPLETED', data: { price: 10 } });

                expect(() =>
                    assertAgreementRecordMutable(existing, { agreementStatus: 'COMPLETED' }),
                ).not.toThrow();
            });
        });
    });

    // Slice-3 (#225) additions symmetric with listTemplatesPaged. Pin the
    // clamping + default-order safeguards for the paged variant that
    // buildCrudRouter delegates to via listService.
    describe('listAgreementsPaged', () => {
        beforeEach(() => {
            db._setReturn([{ count: 0 }]);
        });

        it('clamps limit to 100 when caller requests more', async () => {
            await listAgreementsPaged(context(db), { limit: 500, offset: 0 });
            expect(db.limit).toHaveBeenCalledWith(100);
        });

        it('clamps limit to at least 1 when caller requests less', async () => {
            await listAgreementsPaged(context(db), { limit: 0, offset: 0 });
            expect(db.limit).toHaveBeenCalledWith(1);
        });

        it('clamps offset to at least 0 when caller passes negative', async () => {
            await listAgreementsPaged(context(db), { limit: 10, offset: -5 });
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('applies a default orderClause when caller passes null (pagination determinism)', async () => {
            await listAgreementsPaged(context(db), { limit: 10, offset: 0, orderClause: null });
            expect(db.orderBy).toHaveBeenCalled();
        });

        it('honours a caller-provided orderClause without overriding it', async () => {
            const customClause = { fake: 'orderBy' } as any;
            await listAgreementsPaged(context(db), { limit: 10, offset: 0, orderClause: customClause });
            expect(db.orderBy).toHaveBeenCalledWith(customClause);
        });

        it('surfaces total from the count-query result destructure', async () => {
            db._setReturn([{ count: 42 }]);
            const result = await listAgreementsPaged(context(db), { limit: 10, offset: 0 });
            expect(result.total).toBe(42);
        });
    });

    describe('triggerAgreement TOCTOU template re-resolution', () => {
        const templateA = { id: 10, uri: 'ap://template-a@1.0.0#aaa', hash: 'aaa' };
        const templateB = { id: 20, uri: 'ap://template-b@1.0.0#bbb', hash: 'bbb' };
        const requestBody = { $class: 'org.example.ReqB', value: 1 };

        beforeEach(() => {
            (templateFromDatabase as jest.Mock).mockReset();
            (TemplateArchiveProcessor as jest.Mock).mockReset();
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        it('uses the request normalized by the template resolved under lock', async () => {
            const unlockedAgreement = agreementRow(1, {
                template: templateA.uri,
                templateHash: null,
                data: { $class: 'org.example.ModelA' },
                state: null,
            });
            const lockedAgreement = agreementRow(1, {
                template: templateB.uri,
                templateHash: null,
                data: { $class: 'org.example.ModelB' },
                state: { $class: 'org.example.StateB' },
            });

            const apTemplateA = {
                getRequestTypes: () => ['org.example.ReqB'],
                getModelManager: () => ({ id: 'mmA' }),
                isStateful: () => false,
            };
            const apTemplateB = {
                getRequestTypes: () => ['org.example.ReqB'],
                getModelManager: () => ({ id: 'mmB' }),
                isStateful: () => true,
            };
            const processorB = {
                init: jest.fn(),
                trigger: jest.fn<any>().mockResolvedValue({ response: 'fromB', state: { $class: 'org.example.StateB', n: 2 } }),
            };

            (templateFromDatabase as jest.Mock<any>)
                .mockResolvedValueOnce(apTemplateA)
                .mockResolvedValueOnce(apTemplateB);
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementationOnce(() => processorB);

            const lockedRequest = { ...requestBody, multiplier: 3 };
            const valSpy = jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockResolvedValueOnce({ success: true, data: { ...requestBody, multiplier: 2 } })
                .mockResolvedValueOnce({ success: true, data: lockedRequest });

            // 1. unlocked agreement, 2. templateA, 3. lockedAgreement (FOR UPDATE), 4. templateB
            const selectQueue = [[unlockedAgreement], [templateA], [lockedAgreement], [templateB]];
            const txDb: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                then: (onFulfilled: any, onRejected: any) =>
                    Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected),
            };
            txDb.transaction = jest.fn(async (cb: any) => cb(txDb));

            const result = await triggerAgreement(context(txDb), 1, requestBody);

            expect(result).toEqual({ response: 'fromB', state: { $class: 'org.example.StateB', n: 2 } });
            expect(templateFromDatabase).toHaveBeenCalledTimes(2);
            expect(valSpy).toHaveBeenCalledTimes(2);
            expect(valSpy).toHaveBeenLastCalledWith('org.example.ReqB', requestBody, { id: 'mmB' });
            expect(TemplateArchiveProcessor).toHaveBeenCalledTimes(1);
            expect(TemplateArchiveProcessor).toHaveBeenCalledWith(apTemplateB);
            expect(processorB.trigger).toHaveBeenCalledWith(lockedAgreement.data, lockedRequest, lockedAgreement.state);
        });

        it.each([
            { binding: 'URI', templateHash: null, total: 60, count: 1, writes: 0 },
            { binding: 'hash', templateHash: 'aaa', total: 61, count: 2, writes: 1 },
        ])('uses the locked draft data and honors the $binding binding after a URI spelling change', async ({
            templateHash, total, count, writes,
        }) => {
            const prefix = 'resource:org.accordproject.protocol@1.0.0.Template#';
            const originalTemplate = { ...templateA, uri: prefix + 'ap%3A%2F%2Fquote' };
            const updatedTemplate = { ...templateB, uri: prefix + 'ap://quote' };
            const retainedState = { $class: 'org.example.QuoteState', count: 1 };
            const initial = agreementRow(1, {
                template: originalTemplate.uri,
                templateHash,
                data: { $class: 'org.example.Quote', unitPrice: 14 },
                state: retainedState,
            });
            const locked = {
                ...initial,
                template: updatedTemplate.uri,
                data: { ...initial.data, unitPrice: 20 },
            };
            const quote = { ...requestBody, units: 3 };
            const stateful = {
                getRequestTypes: () => [quote.$class],
                getModelManager: () => ({ id: 'stateful' }),
                isStateful: () => true,
            };
            const stateless = {
                ...stateful,
                getModelManager: () => ({ id: 'stateless' }),
                isStateful: () => false,
            };

            (templateFromDatabase as jest.Mock<any>).mockImplementation(async ({ id }: { id: number }) =>
                id === originalTemplate.id ? stateful : stateless);
            const statefulTrigger = jest.fn(async (data: typeof locked.data, input: typeof quote, state: typeof retainedState) => ({
                result: { total: data.unitPrice * input.units + 1 },
                state: { ...state, count: state.count + 1 },
            }));
            const statelessTrigger = jest.fn(async (data: typeof locked.data, input: typeof quote) => ({
                result: { total: data.unitPrice * input.units },
            }));
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation((template: unknown) => ({
                trigger: template === stateful ? statefulTrigger : statelessTrigger,
            }));
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockImplementation(async (_type, body) => ({ success: true, data: body }));

            const txDb = createMockDb();
            txDb.for = jest.fn().mockReturnThis();
            txDb.limit
                .mockResolvedValueOnce([initial])
                .mockResolvedValueOnce(templateHash ? [originalTemplate] : [updatedTemplate, originalTemplate])
                .mockResolvedValueOnce([locked])
                .mockResolvedValueOnce([originalTemplate, updatedTemplate]);
            txDb.transaction = jest.fn(async (fn: (tx: typeof txDb) => Promise<unknown>) => fn(txDb));
            let savedState = retainedState;
            txDb.update = jest.fn().mockReturnThis();
            txDb.set = jest.fn(({ state }: { state: typeof retainedState }) => {
                savedState = state;
                return txDb;
            });

            const result = await triggerAgreement(context(txDb), 1, quote);

            expect(result.result).toEqual({ total });
            expect(savedState).toEqual({ ...retainedState, count });
            expect(txDb.set).toHaveBeenCalledTimes(writes);
            expect(txDb.for).toHaveBeenCalledWith('update');
            if (templateHash) {
                expect(templateFromDatabase).toHaveBeenCalledTimes(1);
                expect(statefulTrigger).toHaveBeenCalledWith(locked.data, quote, retainedState);
            } else {
                expect(templateFromDatabase).toHaveBeenLastCalledWith(updatedTemplate);
                expect(statelessTrigger).toHaveBeenCalledWith(locked.data, quote, undefined);
                expect(result).not.toHaveProperty('state');
            }
        });

        it('rejects if the locked template no longer accepts the request type', async () => {
            const unlockedAgreement = agreementRow(1, { template: templateA.uri, templateHash: null });
            const lockedAgreement = agreementRow(1, { template: templateB.uri, templateHash: null });

            const apTemplateA = { getRequestTypes: () => ['org.example.ReqB'], getModelManager: () => ({}) };
            const apTemplateB = { getRequestTypes: () => ['org.example.OtherReq'], getModelManager: () => ({}) };

            (templateFromDatabase as jest.Mock<any>)
                .mockResolvedValueOnce(apTemplateA)
                .mockResolvedValueOnce(apTemplateB);
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => ({ init: jest.fn(), trigger: jest.fn() }));
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockImplementation(async (_type, body) => ({ success: true, data: body }));

            const selectQueue = [[unlockedAgreement], [templateA], [lockedAgreement], [templateB]];
            const txDb: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                then: (onFulfilled: any, onRejected: any) =>
                    Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected),
            };
            txDb.transaction = jest.fn(async (cb: any) => cb(txDb));

            await expect(triggerAgreement(context(txDb), 1, requestBody)).rejects.toThrow(InvalidPayloadError);
        });

        it('executes triggerAgreement when template row uses resource:{ns}#{name} URI', async () => {
            const resourceUri = 'resource:org.accordproject.protocol@1.0.0.Template#dan2';
            const agreement = agreementRow(1, {
                template: resourceUri,
                templateHash: null,
                data: { $class: 'org.example.Model' },
                state: { $class: 'org.example.State' },
            });
            const template = { id: 5, uri: resourceUri, hash: null as string | null };
            const apTemplate = {
                getRequestTypes: () => ['org.example.ReqB'],
                getModelManager: () => ({ id: 'mmResource' }),
                isStateful: () => true,
            };
            const processor = {
                init: jest.fn(),
                trigger: jest.fn<any>().mockResolvedValue({ response: 'ok', state: { $class: 'org.example.State', n: 1 } }),
            };

            (templateFromDatabase as jest.Mock<any>).mockResolvedValueOnce(apTemplate);
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementationOnce(() => processor);
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockImplementation(async (_type, body) => ({ success: true, data: body }));

            const selectQueue = [[agreement], [template], [agreement]];
            const txDb: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                then: (onFulfilled: any, onRejected: any) =>
                    Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected),
            };
            txDb.transaction = jest.fn(async (cb: any) => cb(txDb));

            const result = await triggerAgreement(context(txDb), 1, requestBody);

            expect(result).toEqual({ response: 'ok', state: { $class: 'org.example.State', n: 1 } });
            expect(templateFromDatabase).toHaveBeenCalledWith(template);
            expect(processor.trigger).toHaveBeenCalledWith(agreement.data, requestBody, agreement.state);
        });
    });

    describe('createAgreementDrafter', () => {
        beforeEach(() => {
            (templateFromDatabase as jest.Mock).mockReset();
            (TemplateArchiveProcessor as jest.Mock).mockReset();
        });

        it('resolves template and compiles TemplateArchiveProcessor once across multiple draft calls', async () => {
            const agreement = agreementRow(1, {
                template: 'ap://demo@1.0.0#hash',
                templateHash: null,
                data: { $class: 'org.example.Model', value: 1 },
            });
            const tplRow = { id: 10, uri: 'ap://demo@1.0.0#hash', hash: 'hash' };
            const draftMock = jest.fn<any>()
                .mockResolvedValueOnce('probe-1')
                .mockResolvedValueOnce('probe-2')
                .mockResolvedValueOnce('live');
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({ id: 'apTpl' });
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => ({ draft: draftMock }));

            const db = createMockDb();
            db._setReturn([tplRow]);

            const draft = await createAgreementDrafter(context(db), agreement);
            expect(await draft('markdown', '2000-01-01T00:00:00.000Z')).toBe('probe-1');
            expect(await draft('markdown', '2040-06-15T12:34:56.789Z')).toBe('probe-2');
            expect(await draft('markdown')).toBe('live');

            expect(db.select).toHaveBeenCalledTimes(1);
            expect(templateFromDatabase).toHaveBeenCalledTimes(1);
            expect(TemplateArchiveProcessor).toHaveBeenCalledTimes(1);
            expect(draftMock).toHaveBeenCalledTimes(3);
        });
    });

    describe('triggerAgreement serialized JSON fields', () => {
        const templateRow = { id: 10, uri: 'ap://template@1.0.0#aaa', hash: null as string | null };
        const requestBody = { $class: 'org.example.Req', value: 1 };

        beforeEach(() => {
            (templateFromDatabase as jest.Mock).mockReset();
            (TemplateArchiveProcessor as jest.Mock).mockReset();
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        function buildTriggerTxDb(initialAgreement: Record<string, unknown>, lockedAgreement: Record<string, unknown>) {
            const selectQueue = [[initialAgreement], [templateRow], [lockedAgreement]];
            const txDb: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                then: (onFulfilled: any, onRejected: any) =>
                    Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected),
            };
            txDb.transaction = jest.fn(async (cb: any) => cb(txDb));
            return txDb;
        }

        it('parses JSON-string data before processor.init and processor.trigger when state is null', async () => {
            const dataObj = { $class: 'org.example.TemplateModel', clauseId: 'c1' };
            const initState = { $class: 'org.example.State', count: 0 };
            const agreement = agreementRow(1, {
                template: templateRow.uri,
                templateHash: null,
                data: JSON.stringify(dataObj),
                state: null,
            });
            const processor = {
                init: jest.fn<any>().mockResolvedValue({ state: initState }),
                trigger: jest.fn<any>().mockResolvedValue({ result: { ok: true }, state: { ...initState, count: 1 } }),
            };
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                getRequestTypes: () => ['org.example.Req'],
                getModelManager: () => ({}),
                isStateful: () => true,
            });
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => processor);
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockImplementation(async (_type, body) => ({ success: true, data: body }));

            const txDb = buildTriggerTxDb(agreement, agreement);
            const result = await triggerAgreement(context(txDb), 1, requestBody);

            expect(processor.init).toHaveBeenCalledWith(dataObj);
            expect(processor.trigger).toHaveBeenCalledWith(dataObj, requestBody, initState);
            expect(result).toEqual({ result: { ok: true }, state: { $class: 'org.example.State', count: 1 } });
            expect(txDb.set).toHaveBeenCalledWith({ state: { $class: 'org.example.State', count: 1 } });
        });

        it('parses JSON-string data and JSON-string state before processor.trigger without re-initializing', async () => {
            const dataObj = { $class: 'org.example.TemplateModel', clauseId: 'c1' };
            const stateObj = { $class: 'org.example.State', count: 2 };
            const agreement = agreementRow(1, {
                template: templateRow.uri,
                templateHash: null,
                data: JSON.stringify(dataObj),
                state: JSON.stringify(stateObj),
            });
            const processor = {
                init: jest.fn<any>(),
                trigger: jest.fn<any>().mockResolvedValue({ result: { ok: true }, state: { ...stateObj, count: 3 } }),
            };
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                getRequestTypes: () => ['org.example.Req'],
                getModelManager: () => ({}),
                isStateful: () => true,
            });
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => processor);
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockImplementation(async (_type, body) => ({ success: true, data: body }));

            const txDb = buildTriggerTxDb(agreement, agreement);
            await triggerAgreement(context(txDb), 1, requestBody);

            expect(processor.init).not.toHaveBeenCalled();
            expect(processor.trigger).toHaveBeenCalledWith(dataObj, requestBody, stateObj);
        });

        it.each([
            ['data', '{bad-json', null, 'Invalid JSON string for Agreement.data'],
            ['data', '[]', null, 'Agreement.data must deserialize to a JSON object'],
            ['state', JSON.stringify({ $class: 'org.example.TemplateModel' }), '{bad-state', 'Invalid JSON string for Agreement.state'],
            ['state', JSON.stringify({ $class: 'org.example.TemplateModel' }), '123', 'Agreement.state must deserialize to a JSON object'],
        ])('wraps invalid serialized %s as AgreementTriggerError without running trigger or updating DB', async (_field, rawData, rawState, expectedReason) => {
            const agreement = agreementRow(1, {
                template: templateRow.uri,
                templateHash: null,
                data: rawData,
                state: rawState,
            });
            const processor = {
                init: jest.fn<any>(),
                trigger: jest.fn<any>(),
            };
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                getRequestTypes: () => ['org.example.Req'],
                getModelManager: () => ({}),
                isStateful: () => true,
            });
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => processor);
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockImplementation(async (_type, body) => ({ success: true, data: body }));

            const txDb = buildTriggerTxDb(agreement, agreement);
            let caught: unknown;
            try {
                await triggerAgreement(context(txDb), 1, requestBody);
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(AgreementTriggerError);
            expect(caught).toMatchObject({
                code: 'AGREEMENT_TRIGGER_FAILED',
                message: expect.stringContaining(expectedReason),
            });
            expect(processor.init).not.toHaveBeenCalled();
            expect(processor.trigger).not.toHaveBeenCalled();
            expect(txDb.update).not.toHaveBeenCalled();
        });

        it('rejects triggering a SUPERSEDED agreement with AgreementNotTriggerableError before opening a transaction', async () => {
            const agreement = agreementRow(1, {
                template: templateRow.uri,
                templateHash: null,
                agreementStatus: 'SUPERSEDED',
            });
            const processor = {
                init: jest.fn<any>(),
                trigger: jest.fn<any>(),
            };
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                getRequestTypes: () => ['org.example.Req'],
                getModelManager: () => ({}),
                isStateful: () => false,
            });
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => processor);

            const txDb = buildTriggerTxDb(agreement, agreement);
            let caught: unknown;
            try {
                await triggerAgreement(context(txDb), 1, requestBody);
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(AgreementNotTriggerableError);
            expect(caught).toMatchObject({
                statusCode: 409,
                code: 'AGREEMENT_NOT_TRIGGERABLE',
                details: { agreementId: 1, status: 'SUPERSEDED' },
            });
            expect(txDb.transaction).not.toHaveBeenCalled();
            expect(processor.trigger).not.toHaveBeenCalled();
            expect(txDb.update).not.toHaveBeenCalled();
        });

        it('rejects when an agreement transitions to SUPERSEDED concurrently before the FOR UPDATE lock is acquired', async () => {
            const initialAgreement = agreementRow(1, {
                template: templateRow.uri,
                templateHash: null,
                agreementStatus: 'COMPLETED',
            });
            const lockedSuperseded = agreementRow(1, {
                template: templateRow.uri,
                templateHash: null,
                agreementStatus: 'SUPERSEDED',
            });
            const processor = {
                init: jest.fn<any>(),
                trigger: jest.fn<any>(),
            };
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                getRequestTypes: () => ['org.example.Req'],
                getModelManager: () => ({}),
                isStateful: () => false,
            });
            (TemplateArchiveProcessor as jest.Mock<any>).mockImplementation(() => processor);
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockResolvedValue({ success: true, error: null } as any);

            const txDb = buildTriggerTxDb(initialAgreement, lockedSuperseded);
            let caught: unknown;
            try {
                await triggerAgreement(context(txDb), 1, requestBody);
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(AgreementNotTriggerableError);
            expect(caught).toMatchObject({
                statusCode: 409,
                code: 'AGREEMENT_NOT_TRIGGERABLE',
                details: { agreementId: 1, status: 'SUPERSEDED' },
            });
            expect(processor.trigger).not.toHaveBeenCalled();
            expect(txDb.update).not.toHaveBeenCalled();
        });
    });

    describe('triggerAgreement non-triggerable templates', () => {
        const templateA = { id: 10, uri: 'ap://template-a@1.0.0#aaa', hash: null as string | null };
        const templateB = { id: 20, uri: 'ap://template-b@1.0.0#bbb', hash: null as string | null };
        const requestBody = { $class: 'org.example.Req', value: 1 };

        beforeEach(() => {
            (templateFromDatabase as jest.Mock).mockReset();
            (TemplateArchiveProcessor as jest.Mock).mockReset();
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        function buildTxDb(selectQueue: any[][]) {
            const txDb: any = {
                select: jest.fn().mockReturnThis(),
                from: jest.fn().mockReturnThis(),
                where: jest.fn().mockReturnThis(),
                for: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                update: jest.fn().mockReturnThis(),
                set: jest.fn().mockReturnThis(),
                then: (onFulfilled: any, onRejected: any) =>
                    Promise.resolve(selectQueue.shift() ?? []).then(onFulfilled, onRejected),
            };
            txDb.transaction = jest.fn(async (cb: any) => cb(txDb));
            return txDb;
        }

        it.each([
            ['valid payload', requestBody],
            ['empty object payload', {}],
            ['null payload', null],
        ])('rejects a template with hasLogic() === false before opening a transaction (%s)', async (_label, payload) => {
            const agreement = agreementRow(5, { template: templateA.uri, templateHash: null });
            const getRequestTypes = jest.fn();
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                hasLogic: () => false,
                getModelManager: () => ({ getNamespaces: () => ['org.example@1.0.0'] }),
                getRequestTypes,
            });

            const txDb = buildTxDb([[agreement], [templateA]]);

            await expect(triggerAgreement(context(txDb), 5, payload)).rejects.toThrow(TemplateNotTriggerableError);
            expect(getRequestTypes).not.toHaveBeenCalled();
            expect(txDb.transaction).not.toHaveBeenCalled();
            expect(TemplateArchiveProcessor).not.toHaveBeenCalled();
        });

        it('rejects a template missing org.accordproject.runtime@0.2.0 before calling getRequestTypes', async () => {
            const agreement = agreementRow(6, { template: templateA.uri, templateHash: null });
            const getRequestTypes = jest.fn(() => {
                throw new Error('Namespace is not defined for type "org.accordproject.runtime@0.2.0.Request".');
            });
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                hasLogic: () => true,
                getModelManager: () => ({ getNamespaces: () => ['concerto@1.0.0', 'org.example@1.0.0'] }),
                getRequestTypes,
            });

            const txDb = buildTxDb([[agreement], [templateA]]);

            let caught: unknown;
            try {
                await triggerAgreement(context(txDb), 6, requestBody);
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(TemplateNotTriggerableError);
            expect(caught).toMatchObject({
                code: 'TEMPLATE_NOT_TRIGGERABLE',
                statusCode: 422,
                details: {
                    agreementId: 6,
                    reason: 'template does not import org.accordproject.runtime@0.2.0',
                },
            });
            expect(getRequestTypes).not.toHaveBeenCalled();
            expect(txDb.transaction).not.toHaveBeenCalled();
        });

        it('rejects a template whose getRequestTypes() returns an empty list', async () => {
            const agreement = agreementRow(7, { template: templateA.uri, templateHash: null });
            (templateFromDatabase as jest.Mock<any>).mockResolvedValue({
                hasLogic: () => true,
                getModelManager: () => ({
                    getNamespaces: () => ['concerto@1.0.0', 'org.accordproject.runtime@0.2.0'],
                }),
                getRequestTypes: (): string[] => [],
            });

            const txDb = buildTxDb([[agreement], [templateA]]);

            await expect(triggerAgreement(context(txDb), 7, requestBody)).rejects.toMatchObject({
                code: 'TEMPLATE_NOT_TRIGGERABLE',
                statusCode: 422,
                details: {
                    agreementId: 7,
                    reason: 'template declares no request types',
                },
            });
            expect(txDb.transaction).not.toHaveBeenCalled();
        });

        it('rejects when a DRAFT agreement is concurrently rebound to a text-only template before FOR UPDATE lock', async () => {
            const initialAgreement = agreementRow(8, { template: templateA.uri, templateHash: null });
            const reboundAgreement = agreementRow(8, { template: templateB.uri, templateHash: null });

            const triggerableTemplate = {
                hasLogic: () => true,
                getModelManager: () => ({
                    getNamespaces: () => ['concerto@1.0.0', 'org.accordproject.runtime@0.2.0'],
                }),
                getRequestTypes: () => ['org.example.Req'],
                isStateful: () => false,
            };
            const textOnlyTemplate = {
                hasLogic: () => false,
                getModelManager: () => ({
                    getNamespaces: () => ['concerto@1.0.0', 'org.example@1.0.0'],
                }),
                getRequestTypes: jest.fn(() => {
                    throw new Error('should not be called');
                }),
            };

            (templateFromDatabase as jest.Mock<any>)
                .mockResolvedValueOnce(triggerableTemplate)
                .mockResolvedValueOnce(textOnlyTemplate);
            jest.spyOn(concertoValidationModule, 'concertoValidation')
                .mockResolvedValueOnce({ success: true, data: requestBody });

            const txDb = buildTxDb([[initialAgreement], [templateA], [reboundAgreement], [templateB]]);

            await expect(triggerAgreement(context(txDb), 8, requestBody)).rejects.toMatchObject({
                code: 'TEMPLATE_NOT_TRIGGERABLE',
                statusCode: 422,
                details: {
                    agreementId: 8,
                    reason: 'template has no executable logic',
                },
            });
            expect(textOnlyTemplate.getRequestTypes).not.toHaveBeenCalled();
            expect(TemplateArchiveProcessor).not.toHaveBeenCalled();
            expect(txDb.update).not.toHaveBeenCalled();
        });
    });
});
