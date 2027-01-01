/*
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { eq, inArray, type AnyColumn, type SQL } from 'drizzle-orm';

export const TEMPLATE_RELATIONSHIP_PREFIX = 'resource:org.accordproject.protocol@1.0.0.Template#';
export const SHARED_MODEL_RELATIONSHIP_PREFIX = 'resource:org.accordproject.protocol@1.0.0.SharedModel#';
const BARE_TEMPLATE_SCHEMES = ['http', 'https', 'ap'];

/**
 * RFC 3986 §3.1: URI schemes are case-insensitive, so scheme matching in APAP
 * lowercases both sides instead of comparing string prefixes literally —
 * `HTTPS://…`, `HtTpS://…` and `https://…` all match scheme `https`.
 *
 * @param hierarchical require the `scheme://` hierarchical form rather than a
 *                     bare `scheme:` prefix.
 */
export function uriStartsWithScheme(uri: string, scheme: string, hierarchical = false): boolean {
    const schemePrefix = hierarchical ? `${scheme.toLowerCase()}://` : `${scheme.toLowerCase()}:`;
    return uri.toLowerCase().startsWith(schemePrefix);
}

/**
 * Unwraps a Concerto relationship (`resource:{type}#{identifier}`) back to the
 * bare template URI/identifier, decoding one layer of percent escapes while
 * tolerating literal `%` characters that are not valid escape sequences.
 */
export function templateUriFromReference<T extends string | null | undefined>(reference: T): T | string {
    if (!reference || !reference.startsWith('resource:')) return reference;
    const identifier = reference.split('#').slice(1).join('#');
    try {
        return decodeURIComponent(identifier);
    } catch {
        // A literal '%' that is not an escape: the identifier was never encoded.
        return identifier;
    }
}

function normalizeRelationshipReference(reference: string, relationshipPrefix: string): string {
    if (reference.startsWith('resource:')) return reference;
    if (!BARE_TEMPLATE_SCHEMES.some((scheme) => uriStartsWithScheme(reference, scheme, true))) return reference;
    return `${relationshipPrefix}${encodeURIComponent(reference)}`;
}

/**
 * Normalizes bare `http(s)://` and `ap://` template references into a Concerto
 * `resource:org.accordproject.protocol@1.0.0.Template#...` relationship URI.
 * Values that are already `resource:` references (or other schemes) are left unchanged.
 */
export function normalizeAgreementTemplateReference(reference: string): string {
    return normalizeRelationshipReference(reference, TEMPLATE_RELATIONSHIP_PREFIX);
}

/**
 * Normalizes bare `http(s)://` and `ap://` SharedModel references into a Concerto
 * `resource:org.accordproject.protocol@1.0.0.SharedModel#...` relationship URI.
 * Values that are already `resource:` references (or other schemes) are left unchanged.
 */
export function normalizeSharedModelReference(reference: string): string {
    return normalizeRelationshipReference(reference, SHARED_MODEL_RELATIONSHIP_PREFIX);
}

function buildUriCandidates(
    reference: string | null | undefined,
    relationshipPrefix: string,
): string[] {
    if (!reference) return [];

    const candidates = new Set<string>();

    if (reference.startsWith('resource:')) {
        candidates.add(reference);
        const hashIdx = reference.indexOf('#');
        if (hashIdx >= 0) {
            const prefix = reference.slice(0, hashIdx + 1);
            const decoded = templateUriFromReference(reference);
            if (decoded) {
                candidates.add(decoded);
                candidates.add(`${prefix}${decoded}`);
                candidates.add(`${prefix}${encodeURIComponent(decoded)}`);
                candidates.add(`${prefix}${encodeURI(decoded)}`);
            }
        }
    } else {
        candidates.add(reference);
        candidates.add(`${relationshipPrefix}${reference}`);
        candidates.add(`${relationshipPrefix}${encodeURIComponent(reference)}`);
        candidates.add(`${relationshipPrefix}${encodeURI(reference)}`);
    }

    return Array.from(candidates);
}

/**
 * Builds the deduplicated list of equivalent template URI forms in priority
 * order for symmetric lookup between `Template.uri` and `Agreement.template`.
 *
 * Supports:
 * - bare template URIs (`dan2`, `https://...`, `ap://...`),
 * - `resource:...#<id>` template URIs (as emitted by `export-template.js` and
 *   the REST walkthrough), and
 * - `encodeURIComponent` (POST) vs `encodeURI` (PUT Concerto serializer) spellings.
 */
export function templateUriCandidates(reference: string | null | undefined): string[] {
    return buildUriCandidates(reference, TEMPLATE_RELATIONSHIP_PREFIX);
}

/**
 * Builds the deduplicated list of equivalent SharedModel URI forms in priority
 * order for lookup between `SharedModel.uri` and `Template.templateModel.sharedModel`.
 */
export function sharedModelUriCandidates(reference: string | null | undefined): string[] {
    return buildUriCandidates(reference, SHARED_MODEL_RELATIONSHIP_PREFIX);
}

/**
 * True when a template's `templateModel` omits inline `model` and supplies a
 * non-empty `sharedModel` relationship that must be resolved from PostgreSQL.
 */
export function templateNeedsSharedModel(template: unknown): boolean {
    if (!template || typeof template !== 'object') return false;
    const templateModel = (template as Record<string, unknown>).templateModel;
    if (!templateModel || typeof templateModel !== 'object') return false;
    const model = (templateModel as Record<string, unknown>).model;
    const sharedModel = (templateModel as Record<string, unknown>).sharedModel;
    return model == null && typeof sharedModel === 'string' && sharedModel.trim().length > 0;
}

/**
 * Builds a Drizzle equality / `IN (...)` predicate for a non-empty list of
 * candidate URIs, returning `undefined` when the list is empty so callers
 * never emit an empty `IN ()` clause.
 */
export function matchAnyUri(column: AnyColumn, uris: readonly string[]): SQL | undefined {
    if (uris.length === 0) return undefined;
    return uris.length === 1 ? eq(column, uris[0]) : inArray(column, [...uris]);
}
