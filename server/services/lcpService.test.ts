import { jest } from '@jest/globals';
import {
    sha256AtrHash,
    assertAtrHash,
    assertAbsoluteHttpsUrl,
    resolvePublicBaseUrl,
    getAgreementTerms,
    advisoryLegalContextFromMetadata,
    buildAgreementLegalContext,
    buildServerLegalContext,
} from './lcpService';
import { AgreementNotFoundError, InvalidConfigurationError } from './errors';
import { AuthenticatedPrincipal, DevelopmentPrincipal } from '../auth/types';
import { createPolicyContext, createPublicPolicyContext } from './policy';

jest.mock('./agreementService', () => ({
    ...(jest.requireActual('./agreementService') as object),
    convertAgreement: jest.fn(),
    createAgreementDrafter: jest.fn(),
}));

import { convertAgreement, createAgreementDrafter } from './agreementService';
const mockedConvertAgreement = convertAgreement as jest.MockedFunction<typeof convertAgreement>;
const mockedCreateAgreementDrafter = createAgreementDrafter as jest.MockedFunction<typeof createAgreementDrafter>;

function createMockDb() {
    const mock: any = {
        _returnValue: [] as any[],
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
    };
    mock.then = function (onFulfilled: any, onRejected: any) {
        return Promise.resolve(this._returnValue).then(onFulfilled, onRejected);
    };
    mock._setReturn = (val: any[]) => { mock._returnValue = val; };
    return mock;
}

describe('lcpService', () => {
    const ORIGINAL_ENV = process.env;

    beforeEach(() => {
        jest.clearAllMocks();
        process.env = { ...ORIGINAL_ENV };
        delete process.env.APAP_PUBLIC_BASE_URL;
        delete process.env.LCP_TERMS_URL;
        delete process.env.LCP_TERMS_HASH;
        delete process.env.LCP_ROOT_AGREEMENT_ID;
    });

    afterAll(() => {
        process.env = ORIGINAL_ENV;
    });

    describe('sha256AtrHash', () => {
        it('returns a 0x-prefixed lowercase 64-hex digest', () => {
            const hash = sha256AtrHash('hello world');
            expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
        });

        it('is deterministic for the same input', () => {
            expect(sha256AtrHash('same bytes')).toBe(sha256AtrHash('same bytes'));
        });

        it('produces different digests for different input', () => {
            expect(sha256AtrHash('a')).not.toBe(sha256AtrHash('b'));
        });

        it('matches a known SHA-256 vector for the empty string', () => {
            expect(sha256AtrHash('')).toBe(
                '0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            );
        });
    });

    describe('assertAtrHash', () => {
        it('accepts a well-formed digest', () => {
            const valid = sha256AtrHash('x');
            expect(assertAtrHash(valid)).toBe(valid);
        });

        it('rejects a digest missing the 0x prefix', () => {
            expect(() => assertAtrHash('a'.repeat(64))).toThrow(/0x-prefixed/);
        });

        it('rejects uppercase hex', () => {
            expect(() => assertAtrHash(`0x${'A'.repeat(64)}`)).toThrow();
        });

        it('rejects the wrong digest length', () => {
            expect(() => assertAtrHash(`0x${'a'.repeat(63)}`)).toThrow();
        });

        it('throws InvalidConfigurationError on invalid digests', () => {
            expect(() => assertAtrHash('bad-hash')).toThrow(InvalidConfigurationError);
        });
    });

    describe('assertAbsoluteHttpsUrl', () => {
        it('accepts an absolute https URL', () => {
            expect(assertAbsoluteHttpsUrl('https://apap.example/agreements/1', 'label')).toBe(
                'https://apap.example/agreements/1',
            );
        });

        it('rejects http', () => {
            expect(() => assertAbsoluteHttpsUrl('http://apap.example', 'label')).toThrow(/https/);
        });

        it('rejects a relative URL', () => {
            expect(() => assertAbsoluteHttpsUrl('/agreements/1', 'label')).toThrow();
        });

        it('includes the caller-supplied label in the error', () => {
            expect(() => assertAbsoluteHttpsUrl('not a url', 'LCP_TERMS_URL')).toThrow(/LCP_TERMS_URL/);
        });

        it('throws InvalidConfigurationError for invalid or non-https URLs', () => {
            expect(() => assertAbsoluteHttpsUrl('not a url', 'LCP_TERMS_URL')).toThrow(InvalidConfigurationError);
            expect(() => assertAbsoluteHttpsUrl('http://apap.example', 'LCP_TERMS_URL')).toThrow(InvalidConfigurationError);
        });
    });

    describe('resolvePublicBaseUrl', () => {

        it.each([
            'https://apap.example?version=1',
            'https://apap.example#section',
            'https://apap.example?',
            'https://apap.example#',
        ])('rejects a public base URL with query or fragment delimiters: %s', (url) => {
            process.env.APAP_PUBLIC_BASE_URL = url;
            expect(() => resolvePublicBaseUrl()).toThrow(
                /APAP_PUBLIC_BASE_URL.*query strings or fragments/,
            );
        });

        it.each([
            'https://apap.example/path%3Fname',
            'https://apap.example/path%23name',
        ])('preserves encoded path delimiters: %s', (url) => {
            process.env.APAP_PUBLIC_BASE_URL = url;
            expect(resolvePublicBaseUrl()).toBe(url);
        });

        it('preserves query strings and fragments in standalone HTTPS URLs', () => {
            const url = 'https://terms.example/agreement.md?version=1#section';
            expect(assertAbsoluteHttpsUrl(url, 'LCP_TERMS_URL')).toBe(url);
        });

        it('uses the configured APAP_PUBLIC_BASE_URL', () => {
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
            const base = resolvePublicBaseUrl();
            expect(base).toBe('https://apap.example/');
        });

        it('rejects a configured base URL that is not https', () => {
            process.env.APAP_PUBLIC_BASE_URL = 'http://apap.example';
            expect(() => resolvePublicBaseUrl()).toThrow(/https/);
        });

        it('throws instead of deriving the base URL from a request (Host is client-controlled)', () => {
            expect(() => resolvePublicBaseUrl()).toThrow(/APAP_PUBLIC_BASE_URL must be set/);
        });

        it('throws InvalidConfigurationError when unset or containing query/fragment delimiters', () => {
            expect(() => resolvePublicBaseUrl()).toThrow(InvalidConfigurationError);
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example?foo=bar';
            expect(() => resolvePublicBaseUrl()).toThrow(InvalidConfigurationError);
        });
    });

    describe('getAgreementTerms', () => {
        it('hashes exactly the bytes convertAgreement returns', async () => {
            mockedConvertAgreement.mockResolvedValue('# Terms\n\nSome text.');
            const db = createMockDb();

            const result = await getAgreementTerms(db, 1);

            expect(result.body).toBe('# Terms\n\nSome text.');
            expect(result.atrHash).toBe(sha256AtrHash('# Terms\n\nSome text.'));
            expect(result.contentType).toBe('text/markdown; charset=utf-8');
            expect(mockedConvertAgreement).toHaveBeenCalledWith(
                { db, principal: expect.any(DevelopmentPrincipal) },
                1,
                'markdown',
                undefined,
            );
        });

        it('forwards an explicit currentTime so the render can be reproduced', async () => {
            mockedConvertAgreement.mockResolvedValue('pinned body');
            const db = createMockDb();

            const result = await getAgreementTerms(db, 1, 'markdown', '2000-01-01T00:00:00.000Z');

            expect(mockedConvertAgreement).toHaveBeenCalledWith(
                { db, principal: expect.any(DevelopmentPrincipal) },
                1,
                'markdown',
                '2000-01-01T00:00:00.000Z',
            );
            expect(result.atrHash).toBe(sha256AtrHash('pinned body'));
        });

        it('defaults the format to markdown', async () => {
            mockedConvertAgreement.mockResolvedValue('body');
            const db = createMockDb();
            await getAgreementTerms(db, 5);
            expect(mockedConvertAgreement).toHaveBeenCalledWith(
                { db, principal: expect.any(DevelopmentPrincipal) },
                5,
                'markdown',
                undefined,
            );
        });

        it('propagates errors from convertAgreement (e.g. AgreementNotFoundError)', async () => {
            mockedConvertAgreement.mockRejectedValue(new AgreementNotFoundError(999));
            const db = createMockDb();
            await expect(getAgreementTerms(db, 999)).rejects.toThrow(AgreementNotFoundError);
        });
    });

    describe('advisoryLegalContextFromMetadata', () => {
        it('returns acceptanceRequired=false and no optional fields for null metadata', () => {
            const advisory = advisoryLegalContextFromMetadata(null);
            expect(advisory).toEqual({
                acceptanceRequired: false,
                disputeResolution: undefined,
                contact: undefined,
                returns: undefined,
            });
        });

        it('reads acceptanceRequired only from the exact string "true"', () => {
            expect(
                advisoryLegalContextFromMetadata({ values: [{ key: 'lcp.acceptanceRequired', value: 'true' }] })
                    .acceptanceRequired,
            ).toBe(true);
            expect(
                advisoryLegalContextFromMetadata({ values: [{ key: 'lcp.acceptanceRequired', value: 'yes' }] })
                    .acceptanceRequired,
            ).toBe(false);
        });

        it('assembles disputeResolution only from lcp.-prefixed keys, omitting it entirely when absent', () => {
            const advisory = advisoryLegalContextFromMetadata({
                values: [
                    { key: 'lcp.disputeResolution.jurisdiction', value: 'New York, USA' },
                    { key: 'lcp.disputeResolution.method', value: 'Dispute Resolution Service Rules' },
                    { key: 'unrelated.key', value: 'ignored' },
                ],
            });
            expect(advisory.disputeResolution).toEqual({
                method: 'Dispute Resolution Service Rules',
                jurisdiction: 'New York, USA',
                contact: undefined,
                clauseId: undefined,
                source: undefined,
                catalog: undefined,
            });
        });

        it('omits disputeResolution and contact when no relevant keys are present', () => {
            const advisory = advisoryLegalContextFromMetadata({
                values: [{ key: 'lcp.returns', value: 'https://apap.example/returns' }],
            });
            expect(advisory.disputeResolution).toBeUndefined();
            expect(advisory.contact).toBeUndefined();
            expect(advisory.returns).toBe('https://apap.example/returns');
        });

        it('ignores malformed metadata shapes instead of throwing', () => {
            expect(() => advisoryLegalContextFromMetadata({ values: 'not-an-array' })).not.toThrow();
            expect(() => advisoryLegalContextFromMetadata(undefined)).not.toThrow();
            expect(() => advisoryLegalContextFromMetadata({ values: [{ key: 1, value: 2 }] })).not.toThrow();
        });

        it('omits non-https or relative URLs from returns, disputeResolution.source, and disputeResolution.catalog', () => {
            const advisory = advisoryLegalContextFromMetadata({
                values: [
                    { key: 'lcp.returns', value: 'http://example.com/returns' },
                    { key: 'lcp.disputeResolution.source', value: '../clause' },
                    { key: 'lcp.disputeResolution.catalog', value: 'javascript:alert(1)' },
                ],
            });
            expect(advisory.returns).toBeUndefined();
            expect(advisory.disputeResolution).toBeUndefined();
        });

        it('preserves valid https URLs while stripping invalid ones in disputeResolution', () => {
            const advisory = advisoryLegalContextFromMetadata({
                values: [
                    { key: 'lcp.returns', value: 'https://apap.example/returns' },
                    { key: 'lcp.disputeResolution.source', value: 'http://example.com/clause' },
                    { key: 'lcp.disputeResolution.catalog', value: 'https://apap.example/catalog' },
                ],
            });
            expect(advisory.returns).toBe('https://apap.example/returns');
            expect(advisory.disputeResolution).toEqual({
                method: undefined,
                jurisdiction: undefined,
                contact: undefined,
                clauseId: undefined,
                source: undefined,
                catalog: 'https://apap.example/catalog',
            });
        });
    });

    describe('buildAgreementLegalContext', () => {
        it('never sources terms/termsFormat/atrHash/api from metadata, even if metadata sets those keys (agreement not yet frozen)', async () => {
            const db = createMockDb();
            db._setReturn([{
                id: 7,
                agreementStatus: 'DRAFT',
                metadata: {
                    values: [
                        { key: 'lcp.terms', value: 'https://attacker.example/fake-terms' },
                        { key: 'lcp.atrHash', value: `0x${'a'.repeat(64)}` },
                        { key: 'lcp.api', value: 'https://attacker.example/api' },
                    ],
                },
            }]);

            const doc = await buildAgreementLegalContext(db, 7, 'https://apap.example');

            expect(doc.terms).toBe('https://apap.example/agreements/7/terms');
            expect(doc.api).toBe('https://apap.example/agreements/7');
            expect(doc.atrHash).toBeUndefined();
        });

        it('never sources atrHash from metadata even once frozen — the real digest wins, not the attacker-supplied one', async () => {
            const db = createMockDb();
            const mockDraft = jest.fn<any>().mockResolvedValue('the real terms');
            mockedCreateAgreementDrafter.mockResolvedValue(mockDraft);
            db._setReturn([{
                id: 7,
                agreementStatus: 'COMPLETED',
                metadata: { values: [{ key: 'lcp.atrHash', value: `0x${'a'.repeat(64)}` }] },
            }]);

            const doc = await buildAgreementLegalContext(db, 7, 'https://apap.example');

            expect(doc.atrHash).toBe(sha256AtrHash('the real terms'));
            expect(doc.atrHash).not.toBe(`0x${'a'.repeat(64)}`);
        });

        it('omits atrHash while the agreement is still DRAFT (data is still fully mutable)', async () => {
            const db = createMockDb();
            db._setReturn([{ id: 1, agreementStatus: 'DRAFT', metadata: null }]);
            const doc = await buildAgreementLegalContext(db, 1, 'https://apap.example');
            expect(doc.atrHash).toBeUndefined();
            expect(mockedCreateAgreementDrafter).not.toHaveBeenCalled();
            expect(mockedConvertAgreement).not.toHaveBeenCalled();
        });

        it.each([
            ['https://apap.example/api/v1', 'https://apap.example/api/v1/agreements/3/terms', 'https://apap.example/api/v1/agreements/3'],
            ['https://apap.example/api/v1/', 'https://apap.example/api/v1/agreements/3/terms', 'https://apap.example/api/v1/agreements/3'],
            ['https://apap.example/api/v1///', 'https://apap.example/api/v1/agreements/3/terms', 'https://apap.example/api/v1/agreements/3'],
            ['https://apap.example', 'https://apap.example/agreements/3/terms', 'https://apap.example/agreements/3'],
            ['https://apap.example/', 'https://apap.example/agreements/3/terms', 'https://apap.example/agreements/3'],
        ])('preserves subpath prefixes in terms and api URLs for base URL %s', async (baseUrl, expectedTerms, expectedApi) => {
            const db = createMockDb();
            db._setReturn([{ id: 3, agreementStatus: 'DRAFT', metadata: null }]);
            const doc = await buildAgreementLegalContext(db, 3, baseUrl);
            expect(doc.terms).toBe(expectedTerms);
            expect(doc.api).toBe(expectedApi);
        });

        it('includes atrHash from SIGNING onward, hashing exactly the served terms bytes', async () => {
            // agreementService.ts's assertAgreementRecordMutable freezes `data`
            // as soon as SIGNING begins (not just once COMPLETED/SUPERSEDED),
            // so atrHash is safe to claim starting there too.
            const db = createMockDb();
            for (const agreementStatus of ['SIGNING', 'COMPLETED', 'SUPERSEDED']) {
                const mockDraft = jest.fn<any>().mockResolvedValue('# Frozen terms');
                mockedCreateAgreementDrafter.mockResolvedValue(mockDraft);
                db._setReturn([{ id: 1, agreementStatus, metadata: null }]);
                const doc = await buildAgreementLegalContext(db, 1, 'https://apap.example');
                expect(doc.atrHash).toBe(sha256AtrHash('# Frozen terms'));
            }
        });

        it('renders at two sentinel times and the live clock once from a single drafter before trusting the digest', async () => {
            const db = createMockDb();
            const mockDraft = jest.fn<any>().mockResolvedValue('# Frozen terms');
            mockedCreateAgreementDrafter.mockResolvedValue(mockDraft);
            db._setReturn([{ id: 1, agreementStatus: 'COMPLETED', metadata: null }]);

            await buildAgreementLegalContext(db, 1, 'https://apap.example');

            expect(mockedCreateAgreementDrafter).toHaveBeenCalledTimes(1);
            expect(mockedConvertAgreement).not.toHaveBeenCalled();
            const calls = mockDraft.mock.calls;
            expect(calls).toHaveLength(3);
            const probeTimes = calls.slice(0, 2).map((call) => call[1]);
            expect(new Set(probeTimes).size).toBe(2);
            for (const time of probeTimes) {
                expect(typeof time).toBe('string');
            }
            // Third render is the live clock (no currentTime), so the digest is
            // checked against the bytes /terms actually serves.
            expect(calls[2][1]).toBeUndefined();
        });

        it('omits the digest while the probes disagree, without rendering against the live clock', async () => {
            const db = createMockDb();
            const mockDraft = jest.fn<any>()
                .mockResolvedValueOnce('Late Delivery and Penalty - 2000-01-01')
                .mockResolvedValueOnce('Late Delivery and Penalty - 2040-06-15');
            mockedCreateAgreementDrafter.mockResolvedValue(mockDraft);
            db._setReturn([{ id: 1, agreementStatus: 'COMPLETED', metadata: null }]);

            const liveRender = await buildAgreementLegalContext(db, 1, 'https://apap.example');

            expect(liveRender.atrHash).toBeUndefined();
            expect(mockedCreateAgreementDrafter).toHaveBeenCalledTimes(1);
            expect(mockDraft).toHaveBeenCalledTimes(2);
        });

        it('omits the digest when a clock-conditional template only differs at the live clock', async () => {
            // e.g. `now.getDay() === 3`: both sentinel dates miss Wednesday, but
            // Wednesday renders differently. Hashing a probe body would then
            // advertise terms that /terms never serves.
            const db = createMockDb();
            const mockDraft = jest.fn<any>()
                .mockResolvedValueOnce('# Frozen terms')
                .mockResolvedValueOnce('# Frozen terms')
                .mockResolvedValueOnce('# Frozen terms - Wednesday');
            mockedCreateAgreementDrafter.mockResolvedValue(mockDraft);
            db._setReturn([{ id: 1, agreementStatus: 'COMPLETED', metadata: null }]);

            const doc = await buildAgreementLegalContext(db, 1, 'https://apap.example');

            expect(doc.atrHash).toBeUndefined();
            expect(mockedCreateAgreementDrafter).toHaveBeenCalledTimes(1);
            expect(mockDraft).toHaveBeenCalledTimes(3);
        });

        it('throws AgreementNotFoundError when the agreement does not exist', async () => {
            const db = createMockDb();
            db._setReturn([]);
            await expect(buildAgreementLegalContext(db, 404, 'https://apap.example')).rejects.toThrow(
                AgreementNotFoundError,
            );
        });

        it('builds terms and api as absolute URLs under the given base', async () => {
            const db = createMockDb();
            db._setReturn([{ id: 42, agreementStatus: 'DRAFT', metadata: null }]);
            const doc = await buildAgreementLegalContext(db, 42, 'https://apap.example');
            expect(doc.terms).toBe('https://apap.example/agreements/42/terms');
            expect(doc.termsFormat).toBe('markdown');
            expect(doc.api).toBe('https://apap.example/agreements/42');
        });

        it('stamps $class on the document and on nested disputeResolution/contact, matching the generated OpenAPI schema', async () => {
            const db = createMockDb();
            db._setReturn([{
                id: 1,
                agreementStatus: 'DRAFT',
                metadata: {
                    values: [
                        { key: 'lcp.disputeResolution.jurisdiction', value: 'New York, USA' },
                        { key: 'lcp.contact.legal', value: 'legal@apap.example' },
                    ],
                },
            }]);
            const doc = await buildAgreementLegalContext(db, 1, 'https://apap.example');
            expect(doc.$class).toBe('org.accordproject.protocol@1.0.0.LegalContext');
            expect(doc.disputeResolution?.$class).toBe('org.accordproject.protocol@1.0.0.DisputeResolution');
            expect(doc.contact?.$class).toBe('org.accordproject.protocol@1.0.0.Contact');
        });

        it('omits disputeResolution/contact entirely (no bare $class wrapper) when neither has any fields set', async () => {
            const db = createMockDb();
            db._setReturn([{ id: 1, agreementStatus: 'DRAFT', metadata: null }]);
            const doc = await buildAgreementLegalContext(db, 1, 'https://apap.example');
            expect(doc.disputeResolution).toBeUndefined();
            expect(doc.contact).toBeUndefined();
        });
    });

    describe('buildServerLegalContext', () => {
        it('returns undefined when neither LCP_TERMS_URL nor LCP_ROOT_AGREEMENT_ID is set', async () => {
            const db = createMockDb();
            const doc = await buildServerLegalContext(db);
            expect(doc).toBeUndefined();
        });

        it('builds an external document from LCP_TERMS_URL, honoring an optional LCP_TERMS_HASH', async () => {
            process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
            process.env.LCP_TERMS_HASH = sha256AtrHash('irrelevant');
            const db = createMockDb();

            const doc = await buildServerLegalContext(db);

            expect(doc?.terms).toBe('https://terms.example/agreement.md');
            expect(doc?.atrHash).toBe(process.env.LCP_TERMS_HASH);
        });

        it('never fills atrHash from the local sample when LCP_TERMS_HASH is absent for an external URL', async () => {
            process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
            const db = createMockDb();
            const doc = await buildServerLegalContext(db);
            expect(doc?.atrHash).toBeUndefined();
        });

        it('rejects a non-https LCP_TERMS_URL', async () => {
            process.env.LCP_TERMS_URL = 'http://terms.example/agreement.md';
            const db = createMockDb();
            await expect(buildServerLegalContext(db)).rejects.toThrow(/https/);
        });

        it('mirrors an agreement when LCP_ROOT_AGREEMENT_ID is set', async () => {
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
            process.env.LCP_ROOT_AGREEMENT_ID = '3';
            const db = createMockDb();
            db._setReturn([{ id: 3, agreementStatus: 'DRAFT', metadata: null }]);

            const doc = await buildServerLegalContext(db);

            expect(doc?.terms).toBe('https://apap.example/agreements/3/terms');
        });

        it('mirrors the frozen agreement atrHash through the root document too', async () => {
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
            process.env.LCP_ROOT_AGREEMENT_ID = '3';
            mockedCreateAgreementDrafter.mockResolvedValue(jest.fn<any>().mockResolvedValue('root terms'));
            const db = createMockDb();
            db._setReturn([{ id: 3, agreementStatus: 'COMPLETED', metadata: null }]);

            const doc = await buildServerLegalContext(db);

            expect(doc?.atrHash).toBe(sha256AtrHash('root terms'));
        });

        it('rejects a non-numeric LCP_ROOT_AGREEMENT_ID', async () => {
            process.env.LCP_ROOT_AGREEMENT_ID = 'not-a-number';
            const db = createMockDb();
            await expect(buildServerLegalContext(db)).rejects.toThrow(/non-negative integer/);
        });

        it('rejects a decimal or negative LCP_ROOT_AGREEMENT_ID (agreement ids are non-negative integers)', async () => {
            const db = createMockDb();
            for (const invalid of ['1.5', '-1', '1e3']) {
                process.env.LCP_ROOT_AGREEMENT_ID = invalid;
                await expect(buildServerLegalContext(db)).rejects.toThrow(/non-negative integer/);
            }
        });


        it.each([
            '2147483648',
            '9007199254740993',
            '9'.repeat(400),
        ])('rejects out-of-range LCP_ROOT_AGREEMENT_ID: %s', async (invalid) => {
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
            process.env.LCP_ROOT_AGREEMENT_ID = invalid;
            const db = createMockDb();

            await expect(buildServerLegalContext(db))
                .rejects.toThrow(/LCP_ROOT_AGREEMENT_ID.*2147483647/);

            expect(db.select).not.toHaveBeenCalled();
        });

        it.each([
            ['0', 0],
            ['1', 1],
            ['0003', 3],
            ['2147483647', 2147483647],
        ])('preserves valid LCP_ROOT_AGREEMENT_ID: %s', async (configured, expected) => {
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
            process.env.LCP_ROOT_AGREEMENT_ID = configured;
            const db = createMockDb();
            db._setReturn([{
                id: expected,
                agreementStatus: 'DRAFT',
                metadata: null,
            }]);

            const doc = await buildServerLegalContext(db);

            expect(doc?.terms).toBe(
                'https://apap.example/agreements/' + expected + '/terms'
            );
            expect(db.select).toHaveBeenCalledTimes(1);
        });

        it('preserves an empty LCP_ROOT_AGREEMENT_ID as unconfigured', async () => {
            process.env.LCP_ROOT_AGREEMENT_ID = '';
            const db = createMockDb();

            expect(await buildServerLegalContext(db)).toBeUndefined();
            expect(db.select).not.toHaveBeenCalled();
        });

        it('ignores an out-of-range root id when external terms are configured', async () => {
            process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
            process.env.LCP_ROOT_AGREEMENT_ID = '2147483648';
            const db = createMockDb();

            const doc = await buildServerLegalContext(db);

            expect(doc?.terms).toBe('https://terms.example/agreement.md');
            expect(db.select).not.toHaveBeenCalled();
        });

        it('prefers LCP_TERMS_URL over LCP_ROOT_AGREEMENT_ID when both are set', async () => {
            process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
            process.env.LCP_ROOT_AGREEMENT_ID = '3';
            const db = createMockDb();

            const doc = await buildServerLegalContext(db);

            expect(doc?.terms).toBe('https://terms.example/agreement.md');
        });

        it('stamps $class on the external-URL document and its nested disputeResolution/contact', async () => {
            process.env.LCP_TERMS_URL = 'https://terms.example/agreement.md';
            process.env.LCP_DISPUTE_JURISDICTION = 'New York, USA';
            process.env.LCP_CONTACT_LEGAL = 'legal@apap.example';
            const db = createMockDb();

            const doc = await buildServerLegalContext(db);

            expect(doc?.$class).toBe('org.accordproject.protocol@1.0.0.LegalContext');
            expect(doc?.disputeResolution?.$class).toBe('org.accordproject.protocol@1.0.0.DisputeResolution');
            expect(doc?.contact?.$class).toBe('org.accordproject.protocol@1.0.0.Contact');
        });

        it('rejects an unprivileged PolicyContext on local agreement lookup, while createPublicPolicyContext succeeds', async () => {
            process.env.APAP_PUBLIC_BASE_URL = 'https://apap.example';
            process.env.LCP_ROOT_AGREEMENT_ID = '1';
            const db = createMockDb();
            db._setReturn([{ id: 1, agreementStatus: 'DRAFT', metadata: null }]);
            const deniedContext = createPolicyContext(
                db,
                new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], [], {}),
            );

            await expect(buildServerLegalContext(deniedContext)).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
            });
            expect(db.select).not.toHaveBeenCalled();

            const doc = await buildServerLegalContext(createPublicPolicyContext(db));
            expect(doc?.terms).toBe('https://apap.example/agreements/1/terms');
            expect(db.select).toHaveBeenCalledTimes(1);
        });
    });

    describe('PolicyContext authorization on buildAgreementLegalContext', () => {
        it('requires agreements:read when given an AuthenticatedPrincipal, and allows createPublicPolicyContext', async () => {
            const db = createMockDb();
            db._setReturn([{ id: 4, agreementStatus: 'DRAFT', metadata: null }]);
            const deniedContext = createPolicyContext(
                db,
                new AuthenticatedPrincipal('agent-1', 'org-1', ['agent'], [], {}),
            );

            await expect(buildAgreementLegalContext(deniedContext, 4, 'https://apap.example')).rejects.toMatchObject({
                code: 'INSUFFICIENT_SCOPE',
                statusCode: 403,
                details: { action: 'agreements:read', requiredScope: 'apap:agreements:read' },
            });
            expect(db.select).not.toHaveBeenCalled();

            const doc = await buildAgreementLegalContext(createPublicPolicyContext(db), 4, 'https://apap.example');
            expect(doc.terms).toBe('https://apap.example/agreements/4/terms');
            expect(db.select).toHaveBeenCalledTimes(1);
        });
    });
});
