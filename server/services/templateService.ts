import { eq, or, asc, gt, sql, SQL, SQLWrapper, count } from 'drizzle-orm';
import zlib from 'zlib';
import AdmZip from 'adm-zip';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { Agreement, SharedModel, Template } from '../db/schema';
import type { DbExecutor } from '../db/client';
import { isUniqueViolation } from '../db/errors';
import { assertTemplateTextMatchesModel, extractTemplateForDatabase } from '../handlers/templatebuilder';
import { concertoValidation } from '../handlers/concertovalidation';
import {
    TemplateNotFoundError,
    TemplateDuplicateError,
    TemplateImmutableError,
    TemplateInUseError,
    TemplateCiceroVersionMismatchError,
    SharedModelImmutableError,
    SharedModelInUseError,
    InvalidPayloadError,
    ServiceError,
} from './errors';
import { authorize, type PolicyContext } from './policy';
import { matchAnyUri, sharedModelUriCandidates, templateUriCandidates } from './templateUri';

// The exact cicero-core version this server parses/executes `.cta` archives
// with (server/package.json's direct dependency, not a nested copy pulled in
// by @accordproject/template-engine).
const SERVER_CICERO_VERSION: string = require('@accordproject/cicero-core/package.json').version;

// cicero-core's own Template.fromArchive already enforces that an archive's
// declared `accordproject.cicero` semver range is satisfied by the installed
// cicero-core version (and that a range is declared at all) — see
// node_modules/@accordproject/cicero-core's TemplateMetadata constructor.
// It has no typed error for this, only a bare Error whose message always
// mentions "Cicero version" for both failure modes, so that's what we match
// on to route to a typed, machine-readable error instead of a generic 400.
const CICERO_VERSION_ERROR_RX = /cicero version/i;
const CICERO_VERSION_RANGE_RX = /targets Cicero(?: version)? \(?([^\s)]+)\)?/i;

// express.raw's upload limit only caps compressed bytes on the wire; a small
// zip can still declare a huge uncompressed size in its central directory or
// lie in its central directory while inflating past the ceiling. Enforce the
// limit against both declared metadata and actual inflated bytes before
// cicero-core loads the archive.
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;

// Each function takes PolicyContext first so every caller of these shared
// operations uses the same authorization and database path without an internal
// HTTP loop. Some generic REST CRUD paths do not call these functions yet; see
// docs/a2a-release-notes.md before enabling PR 2 authentication.

type TemplateRow = typeof Template.$inferSelect;
type TemplateInsert = typeof Template.$inferInsert;

/**
 * Shared authorized, bounded, stably-ordered query used by both
 * `listTemplates` (`lookahead = 0`) and `listTemplatesWithHasMore` (`lookahead = 1`).
 */
async function queryTemplates(
    context: PolicyContext,
    opts: { limit?: number; offset?: number } = {},
    lookahead: 0 | 1 = 0,
): Promise<{ rows: TemplateRow[]; limit: number; offset: number }> {
    await authorize(context, 'templates:list', { type: 'template-collection' });
    const { db } = context;
    const limit = Math.min(100, Math.max(1, opts.limit ?? 100));
    const offset = Math.max(0, opts.offset ?? 0);
    // Stable pagination: without an explicit order, Postgres is free to return
    // rows in any order between the (limit=50, offset=0) and (limit=50,
    // offset=50) requests the paged `apap://templates{?limit,offset}` MCP
    // resource issues, which can duplicate or skip rows. Mirrors the
    // asc(Template.id) default #225 landed for `listTemplatesPaged` so REST
    // and MCP page over the same stable order.
    const rows = await db
        .select()
        .from(Template)
        .orderBy(asc(Template.id))
        .limit(limit + lookahead)
        .offset(offset);
    return { rows, limit, offset };
}

/**
 * Replaces: makeApiRequest(`${API_BASE_URL}/templates`)
 *
 * Bounded on the primitive so callers cannot regress into unbounded reads.
 * Defaults match the ≤100 cap the existing REST `parseQueryParams` already
 * applies, so the MCP resource path stays token-budget-safe under the
 * `ttlMs` / `cacheScope` hints from #201. Slice 3 REST unification will
 * pass `limit` / `offset` through from `parseQueryParams`.
 */
export async function listTemplates(
    context: PolicyContext,
    opts: { limit?: number; offset?: number } = {},
): Promise<TemplateRow[]> {
    return (await queryTemplates(context, opts, 0)).rows;
}

/**
 * Lists templates with an exact `hasMore` signal using a `limit + 1` lookahead
 * query, avoiding false positives when the total row count is an exact multiple
 * of `limit`. Shares `queryTemplates` with `listTemplates` so authorization,
 * clamping, and ordering stay in one place. `nextOffset` uses the effective
 * page size and is present only when another page exists.
 */
export async function listTemplatesWithHasMore(
    context: PolicyContext,
    opts: { limit?: number; offset?: number } = {},
): Promise<{ items: TemplateRow[]; hasMore: boolean; nextOffset?: number }> {
    const { rows, limit, offset } = await queryTemplates(context, opts, 1);
    const hasMore = rows.length > limit;
    return {
        items: rows.slice(0, limit),
        hasMore,
        ...(hasMore ? { nextOffset: offset + limit } : {}),
    };
}

/** Lists rows for resource discovery, with room for one lookahead row. */
export async function listTemplatesForDiscovery(
    context: PolicyContext,
    limit: number,
    afterId: number | undefined,
): Promise<Pick<TemplateRow, 'id' | 'description'>[]> {
    await authorize(context, 'templates:list', { type: 'template-collection' });
    return context.db.select({ id: Template.id, description: Template.description }).from(Template)
        .where(afterId === undefined ? undefined : gt(Template.id, afterId))
        .orderBy(asc(Template.id))
        .limit(Math.min(101, limit));
}

/** Replaces: makeApiRequest(`${API_BASE_URL}/templates/${id}`) */
export async function getTemplateById(context: PolicyContext, id: number): Promise<TemplateRow> {
    await authorize(context, 'templates:read', { type: 'template', id });
    const { db } = context;
    const rows = await db.select().from(Template).where(eq(Template.id, id)).limit(1);
    if (rows.length === 0) throw new TemplateNotFoundError(String(id));
    return rows[0];
}

// Lookup by URI. The RI uses URIs as external identifiers while MCP tools pass
// numeric ids. Supporting both avoids a class of "which id format?" bugs once
// slice 3 unifies the REST routes.
export async function getTemplateByUri(context: PolicyContext, uri: string): Promise<TemplateRow> {
    await authorize(context, 'templates:read', { type: 'template', id: uri });
    const { db } = context;
    const rows = await db.select().from(Template).where(eq(Template.uri, uri)).limit(1);
    if (rows.length === 0) throw new TemplateNotFoundError(uri);
    return rows[0];
}

// Insert a new template. Catches PG unique constraint violations (23505) and
// surfaces them as TemplateDuplicateError so the caller can map to a clean 409.
export async function createTemplate(
    context: PolicyContext,
    data: TemplateInsert,
): Promise<TemplateRow> {
    await authorize(context, 'templates:create', { type: 'template', id: data.uri });
    const { db } = context;
    try {
        const rows = await db.insert(Template).values(data).returning();
        return rows[0];
    } catch (err: unknown) {
        if (!(err instanceof ServiceError) && isUniqueViolation(err)) {
            throw Object.assign(new TemplateDuplicateError(data.uri), { cause: err });
        }
        throw err;
    }
}

/**
 * Validates a fully extracted Template row against the published protocol
 * model before it is persisted. It also normalizes a non-string `sampleRequest`
 * (archive package.json may carry an object) into the JSON scalar form stored by
 * the CRUD paths.
 *
 * `extractTemplateForDatabase` feeds the archive-upload and external-fetch
 * paths, which bypass `crud.ts`'s Zod + Concerto `validateBody` step. Without
 * this check a row that is missing required Concerto fields (for example
 * `templateModel.typeName`) is accepted and then served to clients that
 * validate responses against `protocol.cto`.
 */
export async function assertTemplateRowIsValid(data: TemplateInsert): Promise<void> {
    // `id` and `hash` are Template table columns, not protocol fields; validate
    // only the Concerto-shaped content. Validate a copy because
    // concertoValidation adds the top-level `$class`.
    const { id: _id, hash: _hash, ...content } = data as Record<string, any>;
    const validation = await concertoValidation('Template', JSON.parse(JSON.stringify(content)));
    if (!validation.success) {
        throw new InvalidPayloadError('Template content does not satisfy the Template schema', {
            errors: validation.error?.errors ?? [],
        });
    }
    // Archive package.json can supply sampleRequest as an object. Persist the
    // normalized JSON string so stored rows match PUT payloads and immutable
    // content comparisons.
    if (content.sampleRequest !== null && content.sampleRequest !== undefined && typeof content.sampleRequest !== 'string') {
        (data as Record<string, unknown>).sampleRequest = validation.data?.sampleRequest;
    }
}

function archiveTooLargeError(totalUncompressed: number): InvalidPayloadError {
    return new InvalidPayloadError('Archive exceeds the maximum allowed uncompressed size', {
        totalUncompressed,
        maxAllowed: MAX_ARCHIVE_UNCOMPRESSED_BYTES,
    });
}

function measureInflatedBytes(compressed: Buffer, totalBeforeEntry: number, remaining: number): Promise<number> {
    return new Promise((resolve, reject) => {
        let bytes = 0;
        let settled = false;
        const inflater = zlib.createInflateRaw();

        inflater.on('data', (chunk: Buffer) => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > remaining) {
                settled = true;
                inflater.destroy();
                reject(archiveTooLargeError(totalBeforeEntry + bytes));
            }
        });
        inflater.on('end', () => {
            if (!settled) {
                settled = true;
                resolve(bytes);
            }
        });
        inflater.on('error', (err: Error) => {
            if (!settled) {
                settled = true;
                reject(new InvalidPayloadError('Uploaded file is not a valid .cta template archive', {
                    reason: err?.message ?? 'Unknown error',
                }));
            }
        });

        inflater.end(compressed);
    });
}

async function assertArchiveUncompressedSize(entries: AdmZip.IZipEntry[]): Promise<void> {
    const totalDeclared = entries.reduce((sum, entry) => sum + entry.header.size, 0);
    if (totalDeclared > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw archiveTooLargeError(totalDeclared);
    }

    let totalInflated = 0;
    for (const entry of entries) {
        if ((entry.header.flags & 0x1) !== 0) {
            throw new InvalidPayloadError('Uploaded file is not a valid .cta template archive', {
                reason: 'Encrypted template archives are not supported',
            });
        }

        let compressed: Buffer;
        try {
            compressed = entry.getCompressedData();
        } catch (err: any) {
            throw new InvalidPayloadError('Uploaded file is not a valid .cta template archive', {
                reason: err?.message ?? 'Unknown error',
            });
        }
        if (entry.isDirectory && compressed.length === 0) continue;

        const remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES - totalInflated;
        const method = entry.header.method;

        if (method === 0) {
            totalInflated += compressed.length;
        } else if (method === 8) {
            totalInflated += await measureInflatedBytes(compressed, totalInflated, remaining);
        } else {
            throw new InvalidPayloadError('Uploaded file is not a valid .cta template archive', {
                reason: `Unsupported ZIP compression method: ${method}`,
            });
        }

        if (totalInflated > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
            throw archiveTooLargeError(totalInflated);
        }
    }
}

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN_BYTES = 22;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_LOCATOR_BYTES = 20;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EOCD_MIN_BYTES = 56;
const ZIP64_EOCD_MIN_SIZE_FIELD = 44n;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const CENTRAL_HEADER_FIXED_BYTES = 46;

function invalidArchiveError(reason: string): InvalidPayloadError {
    return new InvalidPayloadError('Uploaded file is not a valid .cta template archive', {
        reason,
    });
}

// `@types/node` in this package predates `Buffer#readBigUInt64LE`, so assemble
// the unsigned 64-bit little-endian integer from its two 32-bit halves.
function readUInt64LE(archive: Buffer, offset: number): bigint {
    const low = BigInt(archive.readUInt32LE(offset));
    const high = BigInt(archive.readUInt32LE(offset + 4));
    return (high << 32n) | low;
}

/**
 * Verifies that the archive's EOCD record and Central Directory headers agree
 * before handing the buffer to both `adm-zip` and `cicero-core` (`jszip`).
 * `adm-zip` reads exactly `diskEntries` headers while `jszip` keeps scanning
 * until signatures stop and ignores entry-count mismatches, so a lower EOCD
 * count would otherwise hide trailing entries from `assertArchiveUncompressedSize`.
 */
function assertCentralDirectoryConsistent(archive: Buffer): void {
    if (archive.length < EOCD_MIN_BYTES) {
        throw invalidArchiveError('Archive is too small to contain an end of central directory record');
    }

    const searchStart = Math.max(0, archive.length - EOCD_MIN_BYTES - MAX_ZIP_COMMENT_BYTES);
    let eocdOffset = -1;
    for (let i = archive.length - EOCD_MIN_BYTES; i >= searchStart; i--) {
        if (archive.readUInt32LE(i) === EOCD_SIGNATURE) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset === -1) {
        throw invalidArchiveError('End of central directory record not found');
    }

    const commentLength = archive.readUInt16LE(eocdOffset + 20);
    if (eocdOffset + EOCD_MIN_BYTES + commentLength !== archive.length) {
        throw invalidArchiveError('Archive has unexpected trailing bytes after EOCD record');
    }

    const rawDiskNumber = archive.readUInt16LE(eocdOffset + 4);
    const rawCdStartDisk = archive.readUInt16LE(eocdOffset + 6);
    const rawDiskEntries = archive.readUInt16LE(eocdOffset + 8);
    const rawTotalEntries = archive.readUInt16LE(eocdOffset + 10);
    const rawCdSize = archive.readUInt32LE(eocdOffset + 12);
    const rawCdOffset = archive.readUInt32LE(eocdOffset + 16);

    const hasZip64Sentinel =
        rawDiskNumber === 0xffff ||
        rawCdStartDisk === 0xffff ||
        rawDiskEntries === 0xffff ||
        rawTotalEntries === 0xffff ||
        rawCdSize === 0xffffffff ||
        rawCdOffset === 0xffffffff;

    const locatorOffset = eocdOffset - ZIP64_EOCD_LOCATOR_BYTES;
    const hasZip64Locator =
        locatorOffset >= 0 &&
        archive.readUInt32LE(locatorOffset) === ZIP64_EOCD_LOCATOR_SIGNATURE;

    if (hasZip64Sentinel !== hasZip64Locator) {
        throw invalidArchiveError('Inconsistent ZIP64 end of central directory metadata');
    }

    let diskNumber = rawDiskNumber;
    let cdStartDisk = rawCdStartDisk;
    let diskEntries = rawDiskEntries;
    let totalEntries = rawTotalEntries;
    let cdSize = rawCdSize;
    let cdOffset = rawCdOffset;
    let expectedCdEnd = eocdOffset;

    if (hasZip64Sentinel) {
        const locatorDiskNumber = archive.readUInt32LE(locatorOffset + 4);
        const zip64EocdOffsetBig = readUInt64LE(archive, locatorOffset + 8);
        const locatorTotalDisks = archive.readUInt32LE(locatorOffset + 16);
        if (locatorDiskNumber !== 0 || locatorTotalDisks > 1) {
            throw invalidArchiveError('Multi-disk template archives are not supported');
        }
        if (zip64EocdOffsetBig > BigInt(locatorOffset)) {
            throw invalidArchiveError('Invalid ZIP64 end of central directory offset');
        }
        const zip64EocdOffset = Number(zip64EocdOffsetBig);
        if (
            zip64EocdOffset + ZIP64_EOCD_MIN_BYTES > locatorOffset ||
            archive.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIGNATURE
        ) {
            throw invalidArchiveError('ZIP64 end of central directory record not found');
        }
        const zip64SizeBig = readUInt64LE(archive, zip64EocdOffset + 4);
        if (
            zip64SizeBig < ZIP64_EOCD_MIN_SIZE_FIELD ||
            BigInt(zip64EocdOffset) + 12n + zip64SizeBig !== BigInt(locatorOffset)
        ) {
            throw invalidArchiveError('ZIP64 end of central directory record size mismatch');
        }

        const diskEntriesBig = readUInt64LE(archive, zip64EocdOffset + 24);
        const totalEntriesBig = readUInt64LE(archive, zip64EocdOffset + 32);
        const cdSizeBig = readUInt64LE(archive, zip64EocdOffset + 40);
        const cdOffsetBig = readUInt64LE(archive, zip64EocdOffset + 48);
        const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
        if (
            diskEntriesBig > maxSafe ||
            totalEntriesBig > maxSafe ||
            cdSizeBig > maxSafe ||
            cdOffsetBig > maxSafe
        ) {
            throw invalidArchiveError('ZIP64 central directory metadata exceeds safe integer range');
        }

        diskNumber = archive.readUInt32LE(zip64EocdOffset + 16);
        cdStartDisk = archive.readUInt32LE(zip64EocdOffset + 20);
        diskEntries = Number(diskEntriesBig);
        totalEntries = Number(totalEntriesBig);
        cdSize = Number(cdSizeBig);
        cdOffset = Number(cdOffsetBig);
        expectedCdEnd = zip64EocdOffset;
    }

    if (diskNumber !== 0 || cdStartDisk !== 0) {
        throw invalidArchiveError('Multi-disk template archives are not supported');
    }
    if (diskEntries !== totalEntries) {
        throw invalidArchiveError('Central directory entry counts do not match');
    }
    if (cdOffset + cdSize !== expectedCdEnd) {
        throw invalidArchiveError('Central directory does not end cleanly before EOCD record');
    }

    let cursor = cdOffset;
    let entryCount = 0;
    while (cursor < expectedCdEnd) {
        if (
            cursor + CENTRAL_HEADER_FIXED_BYTES > expectedCdEnd ||
            archive.readUInt32LE(cursor) !== CENTRAL_HEADER_SIGNATURE
        ) {
            throw invalidArchiveError('Invalid central directory header');
        }
        const fileNameLength = archive.readUInt16LE(cursor + 28);
        const extraLength = archive.readUInt16LE(cursor + 30);
        const entryCommentLength = archive.readUInt16LE(cursor + 32);
        const nextCursor = cursor + CENTRAL_HEADER_FIXED_BYTES + fileNameLength + extraLength + entryCommentLength;
        if (nextCursor > expectedCdEnd) {
            throw invalidArchiveError('Central directory entry extends past central directory end');
        }
        cursor = nextCursor;
        entryCount += 1;
    }

    if (entryCount !== totalEntries) {
        throw invalidArchiveError('Central directory entry count does not match EOCD record');
    }
}

/**
 * Validates and loads a `.cta` archive buffer, enforcing EOCD/Central Directory
 * consistency and the uncompressed size ceiling (via both ZIP metadata and
 * bounded streaming decompression) before `cicero-core` loads entries, and
 * mapping version/format failures to typed ServiceErrors.
 */
export async function loadValidatedTemplateArchive(archive: Buffer): Promise<ApTemplate> {
    assertCentralDirectoryConsistent(archive);

    let entries;
    try {
        entries = new AdmZip(archive).getEntries();
    } catch (err: any) {
        throw invalidArchiveError(err?.message ?? 'Unknown error');
    }

    await assertArchiveUncompressedSize(entries);

    let apTemplate: ApTemplate;
    try {
        apTemplate = await ApTemplate.fromArchive(archive);
    } catch (err: any) {
        const message: string = err?.message ?? 'Unknown error';
        if (CICERO_VERSION_ERROR_RX.test(message)) {
            const declaredRange = message.match(CICERO_VERSION_RANGE_RX)?.[1];
            throw new TemplateCiceroVersionMismatchError(declaredRange, SERVER_CICERO_VERSION, message);
        }
        throw new InvalidPayloadError('Uploaded file is not a valid .cta template archive', {
            reason: message,
        });
    }
    assertTemplateTextMatchesModel(apTemplate);
    return apTemplate;
}

/**
 * Creates a Template from raw `.cta` archive bytes (as opposed to the
 * already-exploded JSON shape `createTemplate` expects). Parses the archive
 * with cicero-core, rejects it if its declared Cicero compatibility range
 * doesn't cover this server's pinned cicero-core version, and dedupes on
 * content hash the same way the `POST /agreements` external-template fetch
 * already does.
 */
export async function createTemplateFromArchive(
    context: PolicyContext,
    archive: Buffer,
): Promise<TemplateRow> {
    await authorize(context, 'templates:create', { type: 'template-collection' });
    const { db } = context;
    const apTemplate = await loadValidatedTemplateArchive(archive);

    const packageJson: Record<string, any> = apTemplate.getMetadata().getPackageJson();
    const hash = apTemplate.getHash();
    const existing = await db.select().from(Template).where(eq(Template.hash, hash)).limit(1);
    if (existing.length > 0) {
        return existing[0];
    }

    // Accord Project template URI syntax — `ap://<name>@<version>#<hash>`, the
    // same form the template library index publishes and `TemplateLibrary`
    // parses. The fragment is the archive's content hash, so the URI a client
    // gets back identifies these exact bytes.
    const uri = `ap://${packageJson.name}@${packageJson.version}#${hash}`;
    const data = extractTemplateForDatabase(apTemplate, uri, hash) as TemplateInsert;
    await assertTemplateRowIsValid(data);
    try {
        return await createTemplate(context, data);
    } catch (err) {
        // Select-then-insert race: a concurrent upload of the same archive
        // may have inserted between our dedupe check above and this insert,
        // tripping the unique constraint. Treat that as the same "already
        // exists, hand back the existing row" outcome instead of letting a
        // 409 leak out for what the caller sees as a successful re-upload.
        if (err instanceof TemplateDuplicateError) {
            const rows = await db.select().from(Template).where(eq(Template.hash, hash)).limit(1);
            if (rows.length > 0) return rows[0];
        }
        throw err;
    }
}

// Not called from the REST route today -- templates.ts's PUT goes through
// crud.ts's generic router directly against the table, with its own
// guardUpdate pre-check. This function enforces the same content-immutable
// guard itself so any *other* caller (a future MCP tool, a slice-3 REST
// unification) can't reach the table and silently skip it -- the freeze
// belongs at the mutation chokepoint, not only at the current HTTP entry
// point. See assertTemplateContentImmutable.
export async function updateTemplate(
    context: PolicyContext,
    uri: string,
    data: Partial<TemplateInsert>,
): Promise<TemplateRow> {
    await authorize(context, 'templates:update', { type: 'template', id: uri });
    const { db } = context;
    const existingRows = await db.select().from(Template).where(eq(Template.uri, uri)).limit(1);
    if (existingRows.length === 0) throw new TemplateNotFoundError(uri);
    assertTemplateContentImmutable(existingRows[0], data);

    const rows = await db.update(Template).set(data).where(eq(Template.uri, uri)).returning();
    if (rows.length === 0) throw new TemplateNotFoundError(uri);
    return rows[0];
}

// Same rationale as updateTemplate above: enforces assertTemplateNotInUse
// itself rather than relying solely on crud.ts's guardDelete, so a caller
// that bypasses the HTTP route still can't orphan an agreement's template
// lookup.
export async function deleteTemplate(context: PolicyContext, uri: string): Promise<void> {
    await authorize(context, 'templates:delete', { type: 'template', id: uri });
    const { db } = context;
    const existingRows = await db.select().from(Template).where(eq(Template.uri, uri)).limit(1);
    if (existingRows.length === 0) throw new TemplateNotFoundError(uri);
    await assertTemplateNotInUse(existingRows[0], db);

    const rows = await db.delete(Template).where(eq(Template.uri, uri)).returning();
    if (rows.length === 0) throw new TemplateNotFoundError(uri);
}

/**
 * Deep-equality check used only to tell "no-op resend of the same value"
 * apart from an actual attempted change, independent of key order. Mirrors
 * agreementService.ts's deepEqual — duplicated rather than shared, since
 * it's a small generic utility and importing it would couple the two
 * services over something that isn't agreement- or template-specific.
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
 * Guard for the generic CRUD PUT route (see crud.ts's `guardUpdate` hook).
 * Templates have no first-class versioning: `version` is a free-text field
 * with no relational meaning, and there is no endpoint to list or resolve
 * versions of "the same" template (see the LCP atrHash PR discussion). The
 * hash-cache pattern in agreements.ts's template-fetch flow already assumes
 * a template's content is fixed once created — content-addressed by `hash`
 * for auto-fetched templates, cited by `uri` for directly-posted ones — so
 * rather than track which fields are "safe" to edit, a template's content is
 * unconditionally frozen: a new version is a new template (a new row), never
 * an edit in place. A resend of the current, unchanged value is still a
 * no-op, not a violation — same courtesy assertAgreementRecordMutable gives.
 */
export function assertTemplateContentImmutable(existing: TemplateRow, updates: Record<string, unknown>): void {
    for (const key of Object.keys(updates)) {
        // Concerto's serializer emits these as virtual properties, not columns
        // on the Template table. The CRUD PUT path replaces req.body with the
        // serializer's toJSON() output, which always carries a top-level
        // `$class` (and `$identifier` for identified concepts), so without this
        // skip a no-op resend would look like it changed `$class` and every
        // PUT would 409. Mirrors agreementService.ts's immutability guard.
        if (key === '$class' || key === '$identifier') continue;
        if (deepEqual((existing as Record<string, unknown>)[key], updates[key])) continue;
        throw new TemplateImmutableError(existing.id);
    }
}

/**
 * Guard for the generic CRUD DELETE route (see crud.ts's `guardDelete`
 * hook). Deleting a template an agreement still resolves against would
 * orphan that agreement's template lookup (resolveAgreementRuntime in
 * agreementService.ts throws a bare Error, not a typed one, if it can't find
 * the row). Checked two ways because an agreement's `templateHash` isn't
 * always populated — POST /agreements only sets it when the template URI
 * matched a registered retriever and got auto-fetched-and-cached; otherwise
 * the agreement resolves by `template` (uri) directly:
 *
 *   Agreement.templateHash = Template.hash   (only when Template.hash is set)
 *   OR Agreement.template = Template.uri, bare or as the
 *      `resource:...Template#<uri>` relationship (plain or percent-encoded)
 */
export async function assertTemplateNotInUse(existing: TemplateRow, db: DbExecutor): Promise<void> {
    const uriCondition = matchAnyUri(Agreement.template, templateUriCandidates(existing.uri));
    const whereClause = existing.hash
        ? (uriCondition ? or(uriCondition, eq(Agreement.templateHash, existing.hash)) : eq(Agreement.templateHash, existing.hash))
        : uriCondition;
    if (!whereClause) {
        return;
    }

    const referencing = await db
        .select({ id: Agreement.id })
        .from(Agreement)
        .where(whereClause)
        .limit(1);

    if (referencing.length > 0) {
        throw new TemplateInUseError(existing.id);
    }
}

type SharedModelRow = typeof SharedModel.$inferSelect;

/**
 * Guard for PUT /sharedmodels/:id (see crud.ts's `guardUpdate` hook).
 * Because Templates may reference a SharedModel dynamically through
 * `templateModel.sharedModel`, SharedModels must be immutable after creation
 * to preserve Template immutability and LCP `atrHash` guarantees. Mirrors
 * `assertTemplateContentImmutable`: serializer virtuals (`$class`,
 * `$identifier`) are ignored and deep-equal no-op resends are permitted.
 */
export function assertSharedModelContentImmutable(existing: SharedModelRow, updates: Record<string, unknown>): void {
    for (const key of Object.keys(updates)) {
        if (key === '$class' || key === '$identifier') continue;
        if (deepEqual((existing as Record<string, unknown>)[key], updates[key])) continue;
        throw new SharedModelImmutableError(existing.id);
    }
}

/**
 * Guard for DELETE /sharedmodels/:id (see crud.ts's `guardDelete` hook).
 * Blocks deletion when any Template row references this SharedModel via
 * `templateModel.sharedModel`, matching bare, `resource:...#`,
 * `encodeURIComponent`, and `encodeURI` URI spellings.
 *
 * The reference is compared here instead of with `->>` in SQL. `->>` decodes
 * every string in the document, so one template holding a `\u0000` or an
 * unpaired surrogate escape, which a `json` column accepts, would fail the
 * query and block every delete. The raw-text filter decodes nothing, and the
 * templates it returns rarely carry an inline model, so their rows are small.
 */
export async function assertSharedModelNotInUse(existing: SharedModelRow, db: DbExecutor): Promise<void> {
    const candidates = sharedModelUriCandidates(existing.uri);
    if (candidates.length === 0) {
        return;
    }

    const linked = await db
        .select({ templateModel: Template.templateModel })
        .from(Template)
        .where(sql`${Template.templateModel}::text like '%"sharedModel"%'`);

    const inUse = linked.some(({ templateModel }) => {
        const reference = (templateModel as { sharedModel?: unknown } | null)?.sharedModel;
        return typeof reference === 'string' && candidates.includes(reference);
    });
    if (inUse) {
        throw new SharedModelInUseError(existing.id);
    }
}

/**
 * Paginated variant of `listTemplates` for slice-3 REST unification.
 *
 * REST callers (via `buildCrudRouter` in `handlers/crud.ts`) parse
 * pagination + filter + sort from the query string and pass the built
 * clauses in; MCP callers can pass empty clauses to get a straight page.
 * Returning `{ items, total }` gives REST the metadata it needs for the
 * PaginatedResponse envelope and gives MCP the total for SEP-2549
 * cache-hint decisions and future paged resource URIs.
 *
 * Bounds mirror `parseQueryParams`: limit clamped 1..100, offset >= 0.
 * The total count is computed with the same whereClause as the row read,
 * so callers do not need to run a second query themselves.
 */
export async function listTemplatesPaged(
    context: PolicyContext,
    opts: {
        whereClause?: SQL;
        orderClause?: SQLWrapper | null;
        limit: number;
        offset: number;
    },
): Promise<{ items: TemplateRow[]; total: number }> {
    await authorize(context, 'templates:list', { type: 'template-collection' });
    const { db } = context;
    const limit = Math.min(100, Math.max(1, opts.limit));
    const offset = Math.max(0, opts.offset);

    // Read-skew note: count and row-fetch are two separate queries with no
    // shared snapshot. Under concurrent writes a caller can observe `total`
    // and `items.length` disagreeing by one or two rows between the round-
    // trips. Acceptable for list endpoints where pagination metadata is
    // best-effort; wrap both queries in a `repeatable read` transaction if
    // strict consistency is ever required.
    const [{ count: totalRow }] = await db
        .select({ count: count() })
        .from(Template)
        .where(opts.whereClause);

    // Pagination determinism: `limit` + `offset` over an unordered result set
    // can repeat or skip rows across pages. Fall back to `asc(Template.id)`
    // when no order was provided so paging is stable by construction. Callers
    // that DO pass an orderClause take responsibility for tie-breaking on a
    // unique key themselves.
    const orderClause: SQLWrapper = opts.orderClause ?? asc(Template.id);
    const items = await db
        .select()
        .from(Template)
        .where(opts.whereClause)
        .orderBy(orderClause as SQL<unknown>)
        .limit(limit)
        .offset(offset);

    return { items, total: totalRow };
}
