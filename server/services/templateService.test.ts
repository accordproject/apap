import { jest } from '@jest/globals';
import { templateFromDatabase } from '../handlers/templatebuilder';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { DrizzleQueryError } from 'drizzle-orm';
import express from 'express';
import OpenAPIBackend from 'openapi-backend';
import request from 'supertest';
import templatesRouter from '../handlers/templates';
import { globalErrorHandler } from '../middleware/errorHandler';
import {
    listTemplates,
    listTemplatesWithHasMore,
    listTemplatesPaged,
    getTemplateById,
    getTemplateByUri,
    getTemplateByCondition,
    createTemplate,
    createTemplateFromArchive,
    updateTemplate,
    updateTemplateByCondition,
    deleteTemplate,
    deleteTemplateByCondition,
    assertTemplateContentImmutable,
    assertTemplateNotInUse,
    assertTemplateRowIsValid,
} from './templateService';
import {
    DuplicateResourceError,
    TemplateNotFoundError,
    TemplateDuplicateError,
    TemplateImmutableError,
    TemplateInUseError,
    TemplateCiceroVersionMismatchError,
    InvalidPayloadError,
    ServiceError,
} from './errors';
import { eq } from 'drizzle-orm';
import { Template } from '../db/schema';
import { DevelopmentPrincipal } from '../auth/types';
import { createPolicyContext, registerAuthorizationPolicy } from './policy';

// Builds a real `.cta` archive buffer from the late-delivery-and-penalty test
// fixture, optionally overriding the `package.json.accordproject.cicero`
// compatibility range so version-mismatch behavior can be exercised without
// needing a second fixture archive.
function buildArchive(opts: { cicero?: string; packageJsonLogo?: unknown } = {}): Buffer {
    const templatePath = path.join(__dirname, '../test/archives/latedeliveryandpenalty-typescript');
    const zip = new AdmZip();

    const packageJson = JSON.parse(fs.readFileSync(path.join(templatePath, 'package.json'), 'utf8'));
    if (opts.cicero !== undefined) {
        packageJson.accordproject.cicero = opts.cicero;
    }
    if (opts.packageJsonLogo !== undefined) {
        packageJson.logo = opts.packageJsonLogo;
    }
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

// Simulates a zip-bomb archive: a real, small `.cta` whose central directory
// is then tampered to declare an uncompressed size far past
// MAX_ARCHIVE_UNCOMPRESSED_BYTES, without actually allocating that much
// memory. adm-zip writes `header.size` back into the serialized central
// directory on `toBuffer()`, so re-parsing the result reports the lied-about
// size exactly like a real crafted archive would.
function buildOversizedArchive(): Buffer {
    const zip = new AdmZip(buildArchive());
    zip.getEntries()[0].header.size = 100 * 1024 * 1024;
    return zip.toBuffer();
}

// Simulates a spoofed zip bomb: compresses 51 MiB of zeros (~50 KiB compressed)
// and rewrites the central directory's `header.size` to 10 bytes so metadata-only
// checks would pass before decompression.
function buildSpoofedZipBomb(): Buffer {
    const zip = new AdmZip();
    zip.addFile('bomb.txt', Buffer.alloc(51 * 1024 * 1024, 0));
    const reParsed = new AdmZip(zip.toBuffer());
    reParsed.getEntries()[0].header.size = 10;
    return reParsed.toBuffer();
}

// Minimal Template fixtures. The service only touches `uri` and `id`, but
// TemplateInsert requires the not-null json fields (metadata, templateModel,
// text) so include placeholder shapes for those.
type TemplateFixture = {
    uri: string;
    author: string;
    version: string;
    license: string;
    displayName: string;
    description: string;
    keywords: string[];
    metadata: unknown;
    templateModel: unknown;
    text: unknown;
};

const lateDeliveryTemplate: TemplateFixture = {
    uri: 'https://templates.accordproject.org/latedeliveryandpenalty@0.1.0.cta',
    author: 'Accord Project',
    displayName: 'Late Delivery And Penalty',
    version: '0.1.0',
    description: 'A template for late delivery',
    license: 'Apache-2.0',
    keywords: [],
    metadata: {},
    templateModel: {},
    text: {},
};

const helloWorldTemplate: TemplateFixture = {
    uri: 'https://templates.accordproject.org/helloworld@0.1.0.cta',
    author: 'Accord Project',
    displayName: 'Hello World',
    version: '0.1.0',
    description: 'A minimal hello-world template',
    license: 'Apache-2.0',
    keywords: [],
    metadata: {},
    templateModel: {},
    text: {},
};

function toTemplateRow(t: TemplateFixture, id: number): any {
    return { ...t, id, hash: null, logo: null, logic: null, sampleRequest: null };
}

// Fluent Drizzle query builder mock. Every chained method returns the mock so
// db.select().from(Template).where(...).limit(1) and
// db.select().from(Template).limit(N).offset(M) both resolve to the configured
// return value. `limit` and `offset` are both terminal in the sense that they
// each return a thenable that resolves to `_returnValue`, so either
// `.limit(N)` alone (single-row lookups) or `.limit(N).offset(M)` (paged list)
// works without extra ceremony in individual tests.
function createMockDb() {
    const mock: any = {
        _returnValue: [] as any[],
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        for: jest.fn().mockReturnThis(),
        offset: jest.fn().mockReturnThis(),
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        returning: jest.fn(function (this: any) {
            return Promise.resolve(this._returnValue);
        }),
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        delete: jest.fn().mockReturnThis(),
    };
    // Make the fluent chain thenable at any terminal-ish stopping point so
    // callers can `await db.select()...limit(N)` and `await db.select()...limit(N).offset(M)`.
    mock.then = function (onFulfilled: any, onRejected: any) {
        return Promise.resolve(this._returnValue).then(onFulfilled, onRejected);
    };
    mock._setReturn = (val: any[]) => { mock._returnValue = val; };
    mock.transaction = jest.fn((cb: any) => cb(mock));
    return mock;
}

function context(db: ReturnType<typeof createMockDb>) {
    return createPolicyContext(db, new DevelopmentPrincipal());
}

describe('templateService', () => {
    let db: ReturnType<typeof createMockDb>;

    beforeEach(() => {
        db = createMockDb();
    });

    describe('listTemplates', () => {
        it('returns all templates from the database', async () => {
            const rows = [toTemplateRow(lateDeliveryTemplate, 1), toTemplateRow(helloWorldTemplate, 2)];
            db._setReturn(rows);

            const result = await listTemplates(context(db));
            expect(result).toEqual(rows);
            expect(result).toHaveLength(2);
        });

        it('returns an empty array when no templates exist', async () => {
            db._setReturn([]);

            const result = await listTemplates(context(db));
            expect(result).toEqual([]);
        });

        it('clamps limit to 100 when caller requests more', async () => {
            db._setReturn([]);
            await listTemplates(context(db), { limit: 500 });
            expect(db.limit).toHaveBeenCalledWith(100);
        });

        it('clamps limit to at least 1 when caller requests less', async () => {
            db._setReturn([]);
            await listTemplates(context(db), { limit: 0 });
            expect(db.limit).toHaveBeenCalledWith(1);
        });

        it('clamps offset to at least 0 when caller passes negative', async () => {
            db._setReturn([]);
            await listTemplates(context(db), { offset: -5 });
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('defaults to limit=100 and offset=0 when no opts provided', async () => {
            db._setReturn([]);
            await listTemplates(context(db));
            expect(db.limit).toHaveBeenCalledWith(100);
            expect(db.offset).toHaveBeenCalledWith(0);
        });
    });

    describe('listTemplatesWithHasMore', () => {
        it('returns hasMore: false when fewer than limit rows exist', async () => {
            const rows = [toTemplateRow(lateDeliveryTemplate, 1)];
            db._setReturn(rows);

            const result = await listTemplatesWithHasMore(context(db), { limit: 10, offset: 0 });
            expect(result).toEqual({ items: rows, hasMore: false });
        });

        it('returns hasMore: false when row count equals limit (exact multiple)', async () => {
            const rows = [toTemplateRow(lateDeliveryTemplate, 1), toTemplateRow(helloWorldTemplate, 2)];
            db._setReturn(rows);

            const result = await listTemplatesWithHasMore(context(db), { limit: 2, offset: 0 });
            expect(result).toEqual({ items: rows, hasMore: false });
        });

        it('returns hasMore: true and slices off the lookahead row when count exceeds limit', async () => {
            const rows = [
                toTemplateRow(lateDeliveryTemplate, 1),
                toTemplateRow(helloWorldTemplate, 2),
                toTemplateRow(lateDeliveryTemplate, 3),
            ];
            db._setReturn(rows);

            const result = await listTemplatesWithHasMore(context(db), { limit: 2, offset: 0 });
            expect(result.hasMore).toBe(true);
            expect(result.items).toEqual(rows.slice(0, 2));
            expect(result.nextOffset).toBe(2);
        });

        it('uses the clamped page size and offset for nextOffset', async () => {
            db._setReturn(Array.from({ length: 101 }, (_, i) => toTemplateRow(lateDeliveryTemplate, i + 1)));

            const result = await listTemplatesWithHasMore(context(db), { limit: 1000, offset: -5 });
            expect(result.items).toHaveLength(100);
            expect(result.nextOffset).toBe(100);
        });

        it('clamps limit to [1, 100] with +1 lookahead and clamps negative offset to 0', async () => {
            db._setReturn([]);

            await listTemplatesWithHasMore(context(db), { limit: 500, offset: -5 });
            expect(db.limit).toHaveBeenCalledWith(101);
            expect(db.offset).toHaveBeenCalledWith(0);

            await listTemplatesWithHasMore(context(db), { limit: 0 });
            expect(db.limit).toHaveBeenCalledWith(2);

            await listTemplatesWithHasMore(context(db));
            expect(db.limit).toHaveBeenCalledWith(101);
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('orders rows deterministically via orderBy', async () => {
            db._setReturn([]);
            await listTemplatesWithHasMore(context(db), { limit: 10, offset: 0 });
            expect(db.orderBy).toHaveBeenCalled();
        });

        it('authorizes templates:list on template-collection before querying', async () => {
            const denied = new ServiceError('INSUFFICIENT_SCOPE', 403, 'Denied');
            const authorize = jest.fn(async () => { throw denied; });
            const restore = registerAuthorizationPolicy({ authorize });
            const ctx = context(db);
            try {
                await expect(listTemplatesWithHasMore(ctx, { limit: 5 })).rejects.toBe(denied);
                expect(authorize).toHaveBeenCalledWith(
                    ctx,
                    'templates:list',
                    { type: 'template-collection' },
                );
                expect(db.select).not.toHaveBeenCalled();
            } finally {
                restore();
            }
        });
    });

    describe('getTemplateById', () => {
        it('returns the template when it exists', async () => {
            const row = toTemplateRow(lateDeliveryTemplate, 5);
            db._setReturn([row]);

            const result = await getTemplateById(context(db), 5);
            expect(result).toEqual(row);
            expect(db.select).toHaveBeenCalled();
        });

        it('throws TemplateNotFoundError when the id does not exist', async () => {
            db._setReturn([]);

            await expect(getTemplateById(context(db), 999)).rejects.toThrow(TemplateNotFoundError);
            await expect(getTemplateById(context(db), 999)).rejects.toMatchObject({
                code: 'TEMPLATE_NOT_FOUND',
                statusCode: 404,
            });
        });
    });

    describe('getTemplateByUri', () => {
        it('returns the template when URI matches', async () => {
            const row = toTemplateRow(helloWorldTemplate, 2);
            db._setReturn([row]);

            const result = await getTemplateByUri(context(db), helloWorldTemplate.uri);
            expect(result.uri).toBe(helloWorldTemplate.uri);
        });

        it('throws TemplateNotFoundError when URI does not match', async () => {
            db._setReturn([]);

            await expect(
                getTemplateByUri(context(db), 'resource:nonexistent'),
            ).rejects.toThrow(TemplateNotFoundError);
        });
    });

    describe('createTemplate', () => {
        it('inserts and returns the new template', async () => {
            const row = toTemplateRow(lateDeliveryTemplate, 10);
            db._setReturn([row]);

            const result = await createTemplate(context(db), lateDeliveryTemplate);
            expect(result.id).toBe(10);
            expect(db.insert).toHaveBeenCalled();
        });

        it.each([
            ['bare PostgreSQL error', { code: '23505' }],
            ['Drizzle-wrapped PostgreSQL error', new DrizzleQueryError('private SQL', ['private parameter'], Object.assign(new Error('duplicate'), { code: '23505' }))],
        ] as const)('throws TemplateDuplicateError on unique constraint violation: %s', async (_label, failure) => {
            db.returning.mockRejectedValue(failure);

            const duplicate = await createTemplate(context(db), lateDeliveryTemplate).catch((error: unknown) => error);
            expect(duplicate).toBeInstanceOf(TemplateDuplicateError);
            expect((duplicate as { cause: unknown }).cause).toBe(failure);
            expect((duplicate as TemplateDuplicateError).toJSON()).toEqual({
                error: {
                    code: 'TEMPLATE_DUPLICATE',
                    message: `Template with URI already exists: ${lateDeliveryTemplate.uri}`,
                    details: { uri: lateDeliveryTemplate.uri },
                },
            });
        });

        it.each([
            ['bare foreign-key violation', Object.assign(new Error('foreign key'), { code: '23503' })],
            ['wrapped foreign-key violation', new DrizzleQueryError('query', [], Object.assign(new Error('foreign key'), { code: '23503' }))],
            ['arbitrary nested unique code', Object.assign(new Error('unrelated'), { cause: { code: '23505' } })],
            ['ServiceError with a nested unique code', Object.assign(new ServiceError('DOMAIN_ERROR', 422, 'domain rejection'), { cause: { code: '23505' } })],
            ['ServiceError whose own code is 23505', new ServiceError('23505', 418, 'typed code')],
            ['existing TemplateDuplicateError', new TemplateDuplicateError('urn:existing')],
        ] as const)('re-throws unrelated and typed failures by identity: %s', async (_label, failure) => {
            db.returning.mockRejectedValue(failure);
            await expect(createTemplate(context(db), lateDeliveryTemplate)).rejects.toBe(failure);
        });

        it('re-throws non-unique-violation errors as-is', async () => {
            const genericError = new Error('connection lost');
            db.returning.mockRejectedValue(genericError);

            await expect(
                createTemplate(context(db), lateDeliveryTemplate),
            ).rejects.toThrow('connection lost');
        });
    });

    describe('createTemplateFromArchive', () => {
        it.each([
            [{ cicero: '^2.0.0' }, { runtime: 'typescript', template: 'contract', cicero: '^2.0.0' }],
            [{ cicero: '^2.0.0', template: 'clause' }, { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' }],
        ])('uploads and rebuilds archives with package metadata %j', async (accordproject, expected) => {
            const archive = new AdmZip(buildArchive());
            const packageJson = JSON.parse(archive.readAsText('package.json'));
            archive.updateFile('package.json', Buffer.from(JSON.stringify({ ...packageJson, accordproject })));

            let storedRow: any;
            db.values = jest.fn((values: object) => {
                storedRow = { id: 99, ...values };
                return db;
            });
            db.returning = jest.fn(async () => [storedRow]);

            const app = express();
            app.use((_req, res, next) => {
                res.locals.db = db;
                next();
            });
            app.use('/templates', templatesRouter);
            app.use(globalErrorHandler);

            const response = await request(app).post('/templates/archive')
                .set('Content-Type', 'application/octet-stream').send(archive.toBuffer());

            expect(response.status).toBe(201);
            expect(response.body.metadata).toMatchObject(expected);
            expect(storedRow.metadata).toMatchObject(expected);
            const rebuilt = await templateFromDatabase(storedRow);
            expect(rebuilt.getMetadata().getPackageJson().accordproject).toMatchObject(expected);
        }, 45_000);

        it('parses a valid archive whose declared Cicero range is satisfied and inserts it', async () => {
            db._setReturn([]); // no existing row with this hash
            // `.returning()` normally echoes the DB's inserted row; here it echoes
            // back whatever `createTemplate` passed to `.values(...)` so we can
            // assert on the shape `extractTemplateForDatabase` actually produced.
            let insertedValues: any;
            db.values = jest.fn((v: any) => { insertedValues = v; return db; });
            db.returning = jest.fn(() => Promise.resolve([{ id: 99, ...insertedValues }]));

            const request = {
                $class: 'io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyRequest',
                forceMajeure: false,
                agreedDelivery: '2017-12-01T03:24:00Z',
                deliveredAt: '2017-12-20T03:24:00Z',
                goodsValue: 200,
            };
            const archive = new AdmZip(buildArchive());
            archive.addFile('request.json', Buffer.from(JSON.stringify(request)));
            const result = await createTemplateFromArchive(context(db), archive.toBuffer());

            expect(db.insert).toHaveBeenCalled();
            expect(result.hash).toBeTruthy();
            // Accord Project template URI: ap://<name>@<version>#<content hash>
            expect(result.uri).toMatch(/^ap:\/\/latedeliveryandpenalty-typescript@0\.0\.1#[0-9a-f]{64}$/);
            expect(result.metadata).toMatchObject({ cicero: '^2.0.0' });
            expect(result.sampleRequest).toBe(JSON.stringify(request));

            // The row the archive path stores must satisfy the published
            // protocol model, not just be shaped like one. TemplateModel.typeName
            // and Code.type/encoding used to be missing.
            expect(insertedValues.templateModel.typeName).toBe(
                'io.clause.latedeliveryandpenalty@0.1.0.TemplateModel',
            );
            expect(insertedValues.logic.stateType).toBe(
                'org.accordproject.runtime@0.2.0.State',
            );
            expect(insertedValues.logic.codes).toEqual(expect.arrayContaining([
                expect.objectContaining({ type: 'TYPESCRIPT', encoding: 'PLAIN_TEXT' }),
            ]));

            const { hash: _hash, ...storedContent } = insertedValues;
            await expect(assertTemplateRowIsValid(storedContent)).resolves.toBeUndefined();

            const missingTypeName = JSON.parse(JSON.stringify(storedContent));
            delete missingTypeName.templateModel.typeName;
            await expect(assertTemplateRowIsValid(missingTypeName)).rejects.toThrow(InvalidPayloadError);
        });

        it('returns an OpenAPI-valid template after uploading or re-uploading an archive', async () => {
            const spec = JSON.parse(
                fs.readFileSync(path.resolve(__dirname, '../../openapi.json'), 'utf8'),
                (key, value) => key === '$decorators' ? undefined : value,
            );
            const contract = new OpenAPIBackend({
                quick: true,
                definition: {
                    openapi: spec.openapi,
                    info: spec.info,
                    paths: { '/templates/archive': spec.paths['/templates/archive'] },
                    components: spec.components,
                },
            });
            await contract.init();

            let storedRow: any;
            db.values = jest.fn((values: object) => {
                storedRow = { id: 99, ...values };
                return db;
            });
            db.returning = jest.fn(async () => [storedRow]);

            const app = express();
            app.use((_req, res, next) => {
                res.locals.db = db;
                next();
            });
            app.use('/templates', templatesRouter);
            app.use(globalErrorHandler);
            const archive = buildArchive();
            const upload = () => request(app).post('/templates/archive')
                .set('Content-Type', 'application/octet-stream').send(archive);

            const created = await upload();
            expect(created.status).toBe(201);
            const freshValidation = contract.validateResponse(created.body, 'postTemplateArchive', 201);
            expect(freshValidation).toMatchObject({ valid: true, errors: null });

            db._setReturn([storedRow]);
            const cached = await upload();
            expect(cached.status).toBe(201);
            expect(cached.body).toEqual(created.body);
            expect(db.insert).toHaveBeenCalledTimes(1);
        }, 45_000);

        it('normalizes a package.json logo data URI so the stored row passes Concerto validation', async () => {
            db._setReturn([]);
            let insertedValues: any;
            db.values = jest.fn((v: any) => { insertedValues = v; return db; });
            db.returning = jest.fn(() => Promise.resolve([{ id: 99, ...insertedValues }]));
            const logoBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
            const archive = buildArchive({ packageJsonLogo: `data:image/png;base64,${logoBase64}` });

            await createTemplateFromArchive(context(db), archive);

            expect(insertedValues.logo).toEqual({ base64: logoBase64, mimeType: 'image/png' });
            const { hash: _hash, ...storedContent } = insertedValues;
            await expect(assertTemplateRowIsValid(storedContent)).resolves.toBeUndefined();
        }, 30_000);

        it('returns the existing row without inserting when the hash already exists', async () => {
            const archive = buildArchive();
            const existingRow = toTemplateRow(lateDeliveryTemplate, 42);
            db._setReturn([existingRow]);

            const result = await createTemplateFromArchive(context(db), archive);

            expect(result).toEqual(existingRow);
            expect(db.insert).not.toHaveBeenCalled();
        });

        it('throws InvalidPayloadError for bytes that are not a valid .cta archive', async () => {
            await expect(
                createTemplateFromArchive(context(db), Buffer.from('not a zip file')),
            ).rejects.toThrow(InvalidPayloadError);
        });

        it('throws TemplateCiceroVersionMismatchError when the declared range is not satisfied', async () => {
            const archive = buildArchive({ cicero: '^99.0.0' });

            await expect(
                createTemplateFromArchive(context(db), archive),
            ).rejects.toThrow(TemplateCiceroVersionMismatchError);
        });

        it('throws TemplateCiceroVersionMismatchError when no Cicero range is declared', async () => {
            const archive = buildArchive({ cicero: '' });

            await expect(
                createTemplateFromArchive(context(db), archive),
            ).rejects.toThrow(TemplateCiceroVersionMismatchError);
        });

        it('throws InvalidPayloadError when the archive declares an uncompressed size over the ceiling', async () => {
            const archive = buildOversizedArchive();

            await expect(
                createTemplateFromArchive(context(db), archive),
            ).rejects.toThrow(InvalidPayloadError);

            // Rejected before cicero-core ever gets to decompress anything.
            expect(db.select).not.toHaveBeenCalled();
        });

        it('throws InvalidPayloadError when actual decompressed bytes exceed the ceiling despite small header.size', async () => {
            const archive = buildSpoofedZipBomb();

            await expect(
                createTemplateFromArchive(context(db), archive),
            ).rejects.toThrow(InvalidPayloadError);

            expect(db.select).not.toHaveBeenCalled();
        });

        it('throws InvalidPayloadError when a ZIP entry has a valid central directory but corrupted local file header', async () => {
            const archive = Buffer.from(buildArchive());
            archive[0] = 0x00;
            archive[1] = 0x00;

            await expect(
                createTemplateFromArchive(context(db), archive),
            ).rejects.toThrow(InvalidPayloadError);

            expect(db.select).not.toHaveBeenCalled();
        });

        it.each([
            ['bare PostgreSQL error', { code: '23505' }],
            ['Drizzle-wrapped PostgreSQL error', new DrizzleQueryError('query', [], Object.assign(new Error('duplicate'), { code: '23505' }))],
        ] as const)('falls back to the existing row when a concurrent upload wins the insert race: %s', async (_label, failure) => {
            const archive = buildArchive();
            const existingRow = toTemplateRow(lateDeliveryTemplate, 7);

            // First select (pre-insert dedupe check) sees nothing; the insert
            // itself then hits the unique constraint as if a concurrent upload
            // of the same archive landed first; the second select (post-catch
            // re-query) finds the row that concurrent upload just inserted.
            let selectCalls = 0;
            db.then = function (onFulfilled: any, onRejected: any) {
                selectCalls += 1;
                const value = selectCalls === 1 ? [] : [existingRow];
                return Promise.resolve(value).then(onFulfilled, onRejected);
            };
            db.returning = jest.fn(() => Promise.reject(failure));

            const result = await createTemplateFromArchive(context(db), archive);

            expect(result).toEqual(existingRow);
            expect(selectCalls).toBe(2);
        });

        it('propagates the typed duplicate if archive recovery finds no matching hash', async () => {
            // The conflicting row may be deleted between the failed insert and the recovery lookup.
            const failure = new DrizzleQueryError('query', [], Object.assign(new Error('duplicate'), { code: '23505' }));
            db._setReturn([]);
            db.returning.mockRejectedValue(failure);
            await expect(createTemplateFromArchive(context(db), buildArchive())).rejects.toMatchObject({
                code: 'TEMPLATE_DUPLICATE', statusCode: 409, cause: failure,
            });
            expect(db.select).toHaveBeenCalledTimes(2);
        });

        it('does not retry unrelated archive insert failures', async () => {
            const failure = new DrizzleQueryError('query', [], Object.assign(new Error('foreign key'), { code: '23503' }));
            db._setReturn([]);
            db.returning.mockRejectedValue(failure);
            await expect(createTemplateFromArchive(context(db), buildArchive())).rejects.toBe(failure);
            expect(db.select).toHaveBeenCalledTimes(1);
        });
    });

    describe('updateTemplate', () => {
        // Delegates to updateTemplateByCondition, running inside a transaction
        // with a row lock and enforcing assertTemplateContentImmutable.
        it('throws TemplateImmutableError when the update would change a field', async () => {
            const existingRow = toTemplateRow(lateDeliveryTemplate, 1);
            db._setReturn([existingRow]);

            await expect(
                updateTemplate(context(db), lateDeliveryTemplate.uri, { description: 'Updated' }),
            ).rejects.toThrow(TemplateImmutableError);
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
        });

        it('resolves as a no-op resend of the current values', async () => {
            const existingRow = toTemplateRow(lateDeliveryTemplate, 1);
            db.limit = jest.fn<any>().mockResolvedValueOnce([existingRow]);
            db.returning = jest.fn<any>().mockResolvedValueOnce([existingRow]);

            const result = await updateTemplate(context(db), lateDeliveryTemplate.uri, {
                description: existingRow.description,
            });
            expect(result).toEqual(existingRow);
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
        });

        it('throws TemplateNotFoundError when URI does not match', async () => {
            db._setReturn([]);

            await expect(
                updateTemplate(context(db), 'resource:ghost', { description: 'nope' }),
            ).rejects.toThrow(TemplateNotFoundError);
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
        });
    });

    describe('deleteTemplate', () => {
        // Delegates to deleteTemplateByCondition, running inside a transaction
        // with a row lock and enforcing assertTemplateNotInUse.
        it('resolves when the template exists and is not referenced by any agreement', async () => {
            const row = toTemplateRow(lateDeliveryTemplate, 1);
            db.limit = jest.fn<any>()
                .mockResolvedValueOnce([row])
                .mockResolvedValueOnce([]);
            db.returning = jest.fn<any>().mockResolvedValueOnce([row]);

            await expect(deleteTemplate(context(db), lateDeliveryTemplate.uri)).resolves.toBeUndefined();
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
        });

        it('throws TemplateInUseError when an agreement still resolves against it', async () => {
            const row = toTemplateRow(lateDeliveryTemplate, 1);
            db.limit = jest.fn<any>()
                .mockResolvedValueOnce([row])
                .mockResolvedValueOnce([{ id: 42 }]);

            await expect(deleteTemplate(context(db), lateDeliveryTemplate.uri)).rejects.toThrow(TemplateInUseError);
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
        });

        it('throws TemplateNotFoundError when URI does not match', async () => {
            db._setReturn([]);

            await expect(deleteTemplate(context(db), 'resource:ghost')).rejects.toThrow(
                TemplateNotFoundError,
            );
            expect(db.transaction).toHaveBeenCalledTimes(1);
            expect(db.for).toHaveBeenCalledWith('update');
        });
    });

    describe('assertTemplateContentImmutable', () => {
        const row = toTemplateRow(lateDeliveryTemplate, 1);

        it('allows a no-op resend of the current, unchanged values', () => {
            expect(() =>
                assertTemplateContentImmutable(row, { description: lateDeliveryTemplate.description }),
            ).not.toThrow();
        });

        it('allows an empty update body', () => {
            expect(() => assertTemplateContentImmutable(row, {})).not.toThrow();
        });

        // The CRUD PUT path replaces req.body with concertoValidation's
        // serializer.toJSON() output, which always prepends a top-level
        // `$class` (and `$identifier` for identified concepts). Neither is a
        // Template column, so a resend of the same content must stay a no-op.
        it('ignores the serializer virtuals $class and $identifier', () => {
            expect(() =>
                assertTemplateContentImmutable(row, {
                    $class: 'org.accordproject.protocol@1.0.0.Template',
                    $identifier: lateDeliveryTemplate.uri,
                    ...lateDeliveryTemplate,
                }),
            ).not.toThrow();
        });

        it('ignores a body that contains only serializer virtuals', () => {
            expect(() =>
                assertTemplateContentImmutable(row, {
                    $class: 'org.accordproject.protocol@1.0.0.Template',
                    $identifier: lateDeliveryTemplate.uri,
                }),
            ).not.toThrow();
        });

        it('still rejects a real change when the body carries serializer virtuals', () => {
            expect(() =>
                assertTemplateContentImmutable(row, {
                    $class: 'org.accordproject.protocol@1.0.0.Template',
                    $identifier: lateDeliveryTemplate.uri,
                    ...lateDeliveryTemplate,
                    description: 'a different description',
                }),
            ).toThrow(TemplateImmutableError);
        });

        // Only the top-level virtuals are skipped. A `$class` nested inside a
        // stored json column is real content and must still be compared.
        it('still compares nested $class values inside stored json columns', () => {
            const rowWithNestedClass = toTemplateRow({
                ...lateDeliveryTemplate,
                templateModel: {
                    $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
                    typeName: 'org.example.TemplateModel',
                },
            }, 1);

            expect(() =>
                assertTemplateContentImmutable(rowWithNestedClass, {
                    templateModel: {
                        $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
                        typeName: 'org.example.OtherTemplateModel',
                    },
                }),
            ).toThrow(TemplateImmutableError);
        });

        // Archive rows (extractTemplateForDatabase) store nested concepts without
        // `$class`; the PUT body from Concerto's toJSON() has it on every one.
        it('allows a resend whose only difference is $class the stored row omits', () => {
            const archiveRow = toTemplateRow({
                ...lateDeliveryTemplate,
                metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
                text: { templateText: 'hello' },
            }, 1);

            expect(() =>
                assertTemplateContentImmutable(archiveRow, {
                    metadata: {
                        $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
                        runtime: 'typescript',
                        template: 'clause',
                        cicero: '^2.0.0',
                    },
                    text: { $class: 'org.accordproject.protocol@1.0.0.Text', templateText: 'hello' },
                }),
            ).not.toThrow();
            expect(() =>
                assertTemplateContentImmutable(archiveRow, {
                    text: { $class: 'org.accordproject.protocol@1.0.0.Text', templateText: 'changed' },
                }),
            ).toThrow(TemplateImmutableError);
        });

        it('rejects any attempted change to a content field', () => {
            expect(() =>
                assertTemplateContentImmutable(row, { description: 'a different description' }),
            ).toThrow(TemplateImmutableError);
        });

        it('rejects a change to a nested/object field (templateModel)', () => {
            expect(() =>
                assertTemplateContentImmutable(row, { templateModel: { changed: true } }),
            ).toThrow(TemplateImmutableError);
        });

        it('rejects even a cosmetic-looking field like displayName — there is no allowlist', () => {
            expect(() =>
                assertTemplateContentImmutable(row, { displayName: 'New Name' }),
            ).toThrow(TemplateImmutableError);
        });

        it('the thrown error carries the template id and a 409 status', () => {
            try {
                assertTemplateContentImmutable(row, { description: 'changed' });
                throw new Error('expected assertTemplateContentImmutable to throw');
            } catch (err) {
                expect(err).toBeInstanceOf(TemplateImmutableError);
                expect((err as TemplateImmutableError).statusCode).toBe(409);
                expect((err as TemplateImmutableError).code).toBe('TEMPLATE_IMMUTABLE');
            }
        });
    });

    describe('assertTemplateNotInUse', () => {
        const row = toTemplateRow(lateDeliveryTemplate, 1);
        const rowWithHash = { ...row, hash: 'a'.repeat(64) };

        it('resolves when no agreement references the template', async () => {
            db._setReturn([]);
            await expect(assertTemplateNotInUse(row, db)).resolves.toBeUndefined();
        });

        it('rejects when an agreement references the template by uri', async () => {
            db._setReturn([{ id: 42 }]);
            await expect(assertTemplateNotInUse(row, db)).rejects.toThrow(TemplateInUseError);
        });

        it('rejects when an agreement references the template by cached templateHash', async () => {
            db._setReturn([{ id: 42 }]);
            await expect(assertTemplateNotInUse(rowWithHash, db)).rejects.toThrow(TemplateInUseError);
        });

        it('matches POST and PUT relationships, including a URI\'s own percent escapes', async () => {
            const { PgDialect } = require('drizzle-orm/pg-core');
            const dialect = new PgDialect();
            const escapedRow = { ...row, uri: 'https://example.org/a%20b.cta?x=a%2Fb', hash: null };
            db._setReturn([]);

            await assertTemplateNotInUse(escapedRow, db);

            const compiled = dialect.sqlToQuery(db.where.mock.calls[0][0]);
            expect(compiled.sql).toContain('"template" in ($1, $2, $3, $4)');
            expect(compiled.params).toEqual([
                escapedRow.uri,
                `resource:org.accordproject.protocol@1.0.0.Template#${escapedRow.uri}`,
                `resource:org.accordproject.protocol@1.0.0.Template#${encodeURIComponent(escapedRow.uri)}`,
                `resource:org.accordproject.protocol@1.0.0.Template#${encodeURI(escapedRow.uri)}`,
            ]);
        });

        it('matches resource-prefixed Template URIs against exact, bare, and PUT-encoded Agreement references', async () => {
            const { PgDialect } = require('drizzle-orm/pg-core');
            const dialect = new PgDialect();
            const prefixedRow = {
                ...row,
                uri: 'resource:org.accordproject.protocol@1.0.0.Template#dan 2',
                hash: null,
            };
            db._setReturn([]);

            await assertTemplateNotInUse(prefixedRow, db);

            const compiled = dialect.sqlToQuery(db.where.mock.calls[0][0]);
            expect(compiled.params).toEqual([
                'resource:org.accordproject.protocol@1.0.0.Template#dan 2',
                'dan 2',
                'resource:org.accordproject.protocol@1.0.0.Template#dan%202',
            ]);
        });

        it('resolves for a hash-less template with no referencing agreement', async () => {
            db._setReturn([]);
            await expect(assertTemplateNotInUse(row, db)).resolves.toBeUndefined();
        });

        it('the thrown error carries the template id and a 409 status', async () => {
            db._setReturn([{ id: 42 }]);
            try {
                await assertTemplateNotInUse(row, db);
                throw new Error('expected assertTemplateNotInUse to throw');
            } catch (err) {
                expect(err).toBeInstanceOf(TemplateInUseError);
                expect((err as TemplateInUseError).statusCode).toBe(409);
                expect((err as TemplateInUseError).code).toBe('TEMPLATE_IN_USE');
            }
        });
    });

    // Slice-3 (#225) additions: the paged variant is what buildCrudRouter
    // delegates to via `listService`. These pin the safeguards Niall's #226
    // review flagged as missing: bounds clamping and pagination determinism.
    describe('listTemplatesPaged', () => {
        beforeEach(() => {
            // Both the count query and the row query resolve through the
            // shared thenable. Setting `[{ count: 0 }]` is enough for these
            // tests because they inspect what was called, not what came back.
            db._setReturn([{ count: 0 }]);
        });

        it('clamps limit to 100 when caller requests more', async () => {
            await listTemplatesPaged(context(db), { limit: 500, offset: 0 });
            expect(db.limit).toHaveBeenCalledWith(100);
        });

        it('clamps limit to at least 1 when caller requests less', async () => {
            await listTemplatesPaged(context(db), { limit: 0, offset: 0 });
            expect(db.limit).toHaveBeenCalledWith(1);
        });

        it('clamps offset to at least 0 when caller passes negative', async () => {
            await listTemplatesPaged(context(db), { limit: 10, offset: -5 });
            expect(db.offset).toHaveBeenCalledWith(0);
        });

        it('applies a default orderClause when caller passes null (pagination determinism)', async () => {
            // Without a fallback, `limit`/`offset` over an unordered result
            // set can repeat or skip rows across pages. The service defaults
            // to `asc(Template.id)` so this test proves `orderBy` fires even
            // when the caller passes explicit null.
            await listTemplatesPaged(context(db), { limit: 10, offset: 0, orderClause: null });
            expect(db.orderBy).toHaveBeenCalled();
        });

        it('honours a caller-provided orderClause without overriding it', async () => {
            const customClause = { fake: 'orderBy' } as any;
            await listTemplatesPaged(context(db), { limit: 10, offset: 0, orderClause: customClause });
            expect(db.orderBy).toHaveBeenCalledWith(customClause);
        });

        it('surfaces total from the count-query result destructure', async () => {
            db._setReturn([{ count: 42 }]);
            const result = await listTemplatesPaged(context(db), { limit: 10, offset: 0 });
            expect(result.total).toBe(42);
        });
    });

    describe('condition-based CRUD helpers', () => {
        function buildTxDb(options: {
            selectQueue?: any[][];
            updateRows?: any[];
            updateError?: unknown;
            deleteRows?: any[];
        } = {}) {
            const queue = [...(options.selectQueue ?? [])];
            const db: any = {
                select: jest.fn().mockImplementation(() => {
                    const rows = queue.shift() ?? [];
                    return {
                        from: jest.fn().mockReturnThis(),
                        where: jest.fn().mockReturnThis(),
                        for: jest.fn().mockReturnThis(),
                        limit: jest.fn<any>().mockResolvedValue(rows),
                    };
                }),
                update: jest.fn().mockReturnValue({
                    set: jest.fn().mockReturnValue({
                        where: jest.fn().mockReturnValue({
                            returning: jest.fn<any>().mockImplementation(() =>
                                options.updateError !== undefined
                                    ? Promise.reject(options.updateError)
                                    : Promise.resolve(options.updateRows ?? []),
                            ),
                        }),
                    }),
                }),
                delete: jest.fn().mockReturnValue({
                    where: jest.fn().mockReturnValue({
                        returning: jest.fn<any>().mockResolvedValue(options.deleteRows ?? []),
                    }),
                }),
            };
            db.transaction = jest.fn((cb: any) => cb(db));
            return db;
        }

        it('getTemplateByCondition returns row or throws TemplateNotFoundError', async () => {
            await expect(
                getTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[lateDeliveryTemplate]] })),
                    '1',
                    eq(Template.id, 1),
                ),
            ).resolves.toEqual(lateDeliveryTemplate);
            await expect(
                getTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[]] })),
                    '99',
                    eq(Template.id, 99),
                ),
            ).rejects.toThrow(TemplateNotFoundError);
        });

        it('updateTemplateByCondition locks row, enforces immutability, and maps duplicate/not-found', async () => {
            const okDb = buildTxDb({
                selectQueue: [[lateDeliveryTemplate]],
                updateRows: [lateDeliveryTemplate],
            });
            await expect(
                updateTemplateByCondition(context(okDb), '1', eq(Template.id, 1), {
                    description: lateDeliveryTemplate.description,
                }),
            ).resolves.toEqual(lateDeliveryTemplate);
            expect(okDb.transaction).toHaveBeenCalledTimes(1);

            await expect(
                updateTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[lateDeliveryTemplate]] })),
                    '1',
                    eq(Template.id, 1),
                    { description: 'Changed' },
                ),
            ).rejects.toThrow(TemplateImmutableError);

            await expect(
                updateTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[]], updateRows: [] })),
                    '99',
                    eq(Template.id, 99),
                    {},
                ),
            ).rejects.toThrow(TemplateNotFoundError);

            await expect(
                updateTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[lateDeliveryTemplate]], updateError: { code: '23505' } })),
                    '1',
                    eq(Template.id, 1),
                    { description: lateDeliveryTemplate.description },
                ),
            ).rejects.toThrow(DuplicateResourceError);
        });

        it('deleteTemplateByCondition locks row, enforces in-use guard, and throws not-found when missing', async () => {
            const okDb = buildTxDb({
                selectQueue: [[lateDeliveryTemplate], []],
                deleteRows: [lateDeliveryTemplate],
            });
            await expect(
                deleteTemplateByCondition(context(okDb), '1', eq(Template.id, 1)),
            ).resolves.toBeUndefined();
            expect(okDb.transaction).toHaveBeenCalledTimes(1);

            await expect(
                deleteTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[lateDeliveryTemplate], [{ id: 1 }]] })),
                    '1',
                    eq(Template.id, 1),
                ),
            ).rejects.toThrow(TemplateInUseError);

            await expect(
                deleteTemplateByCondition(
                    context(buildTxDb({ selectQueue: [[]], deleteRows: [] })),
                    '99',
                    eq(Template.id, 99),
                ),
            ).rejects.toThrow(TemplateNotFoundError);
        });
    });
});
