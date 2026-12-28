import { eq, sql } from 'drizzle-orm';
import { matchAnyUri, templateUriCandidates, templateUriFromReference } from './templateUri';
import type { DbExecutor, DatabaseTransaction } from '../db/client';
import { Template } from '../db/schema';
import { TemplateNotFoundError } from './errors';

const RESOURCE_PREFIX = 'resource:';

// Include relationships whose decoded identifier is itself a relationship URI.
// The deletion guard and usage discovery have separate prefilters.
export function templateUsageRelationshipPattern(uri: string): string {
    const identifier = '(?:' + regexLiteral(uri) + '|' + encodedIdentifierPattern(uri) + ')';
    return '^(?:' + encodedTemplateRelationshipPattern(uri).slice(1, -1)
        + '|resource:[^#]*#' + identifier + ')$';
}

// Bind a single value even when a template has many distinct reference spellings.
export function uriSet(values: readonly string[]) {
    return sql`(select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;
}

function preferredTemplate<T extends { uri: string }>(candidates: readonly string[], byUri: ReadonlyMap<string, T>) {
    for (const uri of candidates) {
        const match = byUri.get(uri);
        if (match) return match;
    }
    return undefined;
}

/** Resolve distinct URI bindings together using the point lookup's precedence. */
export async function findTemplateReferenceIds(db: DbExecutor, references: readonly string[]) {
    const candidatesByReference = references.map(reference => [reference, templateUriCandidates(reference)] as const);
    const uris = [...new Set(candidatesByReference.flatMap(([, candidates]) => candidates))];
    if (uris.length === 0) return new Map<string, number>();

    const rows = await db.select({ id: Template.id, uri: Template.uri }).from(Template)
        .where(sql`${Template.uri} in ${uriSet(uris)}`);
    const byUri = new Map(rows.map(row => [row.uri, row]));
    const result = new Map<string, number>();
    for (const [reference, candidates] of candidatesByReference) {
        const match = preferredTemplate(candidates, byUri);
        if (match) result.set(reference, match.id);
    }
    return result;
}

export function templateReferenceSpellings(uri: string): string[] {
    const candidates = templateUriCandidates(uri);
    if (uri.startsWith(RESOURCE_PREFIX)) {
        const separator = uri.indexOf('#');
        // A bare reference can synthesize the exact stored relationship
        // even when its raw identifier contains literal URI escapes.
        if (separator >= 0) candidates.push(uri.slice(separator + 1));
        return [...new Set(candidates)];
    }
    return candidates.filter(reference => templateUriFromReference(reference) === uri);
}

// Match historical relationships that decode once to this exact URI, even if
// they used mixed or lowercase escapes. A literal percent in the target must
// be encoded as %25. The exact spellings handle undecodable raw identifiers.
function regexLiteral(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function encodedIdentifierPattern(identifier: string): string {
    return Array.from(identifier, character => {
        const encoded = Buffer.from(character).toString('hex').replace(/[\da-f]{2}/g, byte =>
            '%' + byte.replace(/[a-f]/g, letter => `[${letter}${letter.toUpperCase()}]`));
        if (character === '%') return encoded;
        return '(?:' + regexLiteral(character) + '|' + encoded + ')';
    }).join('');
}

export function encodedTemplateRelationshipPattern(uri: string): string {
    if (!uri.startsWith(RESOURCE_PREFIX)) {
        return '^resource:[^#]*#' + encodedIdentifierPattern(uri) + '$';
    }

    // The forward lookup tries the exact relationship and also synthesizes
    // spellings from the decoded identifier. A stored relationship with a
    // literal escape can therefore match either identifier on read.
    const separator = uri.indexOf('#');
    if (separator < 0) return '^' + regexLiteral(uri) + '$';
    const prefix = uri.slice(0, separator + 1);
    const identifiers = new Set([uri.slice(separator + 1), templateUriFromReference(uri)]);
    return '^' + regexLiteral(prefix) + '(?:' +
        Array.from(identifiers, encodedIdentifierPattern).join('|') + ')$';
}

function canDeferTemplate(uri: string): boolean {
    if (/\s|%(?![\da-f]{2})/i.test(uri)) return false;
    const parsed = URL.canParse(uri) ? new URL(uri) : undefined;
    return !!parsed && parsed.protocol.length > 2 && !!(parsed.host || parsed.pathname) && !['ap:', 'http:', 'https:', 'resource:', 'apap:'].includes(parsed.protocol);
}

export async function findTemplateReference(
    db: DbExecutor,
    reference: string | null | undefined,
    lock?: 'key share',
) {
    const candidates = templateUriCandidates(reference);
    const condition = matchAnyUri(Template.uri, candidates);
    if (!condition) return undefined;

    const query = db.select().from(Template).where(condition);
    const rows = await (lock ? query.for(lock) : query).limit(candidates.length);
    return rows.length === 1
        ? rows[0]
        : preferredTemplate(candidates, new Map(rows.map(row => [row.uri, row]))) ?? rows[0];
}

export async function lockTemplateReference(
    tx: DatabaseTransaction,
    reference: string | null | undefined,
    hash?: string | null,
): Promise<void> {
    const uri = templateUriFromReference(reference);
    if (hash) {
        const rows = await tx.select({ id: Template.id }).from(Template)
            .where(eq(Template.hash, hash)).for('key share').limit(1);
        if (rows.length === 0) throw new TemplateNotFoundError(hash, 422);
        return;
    }
    if (uri == null) return;

    if (canDeferTemplate(uri)) {
        // An external URI may already belong to a local row. Observe that row
        // before taking the lock so a concurrent delete cannot turn it into a
        // deferred reference when the locking SELECT wakes up.
        const existing = await findTemplateReference(tx, reference);
        if (!existing) return;
        const locked = await tx.select({ id: Template.id }).from(Template)
            .where(eq(Template.id, existing.id)).for('key share').limit(1);
        if (locked.length === 0) throw new TemplateNotFoundError(uri, 422);
        return;
    }

    if (!await findTemplateReference(tx, reference, 'key share')) throw new TemplateNotFoundError(uri, 422);
}
