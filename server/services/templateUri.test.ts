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

import { describe, it, expect } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Agreement, SharedModel, Template } from '../db/schema';
import {
    TEMPLATE_RELATIONSHIP_PREFIX,
    SHARED_MODEL_RELATIONSHIP_PREFIX,
    templateUriFromReference,
    normalizeAgreementTemplateReference,
    templateUriCandidates,
    sharedModelUriCandidates,
    templateNeedsSharedModel,
    matchAnyUri,
} from './templateUri';

const dialect = new PgDialect();

describe('templateUriFromReference', () => {
    it('passes through null, undefined, empty strings, and bare URIs unchanged', () => {
        expect(templateUriFromReference(null)).toBeNull();
        expect(templateUriFromReference(undefined)).toBeUndefined();
        expect(templateUriFromReference('')).toBe('');
        expect(templateUriFromReference('dan2')).toBe('dan2');
        expect(templateUriFromReference('https://templates.accordproject.org/late@1.0.0.cta'))
            .toBe('https://templates.accordproject.org/late@1.0.0.cta');
        expect(templateUriFromReference('ap://latedelivery@1.0.0#abc123'))
            .toBe('ap://latedelivery@1.0.0#abc123');
    });

    it('unwraps and decodes resource relationships, preserving embedded hash fragments', () => {
        expect(templateUriFromReference(`${TEMPLATE_RELATIONSHIP_PREFIX}dan2`)).toBe('dan2');
        expect(
            templateUriFromReference(
                `${TEMPLATE_RELATIONSHIP_PREFIX}https%3A%2F%2Ftemplates.accordproject.org%2Flate%401.0.0.cta`,
            ),
        ).toBe('https://templates.accordproject.org/late@1.0.0.cta');
        expect(
            templateUriFromReference(`${TEMPLATE_RELATIONSHIP_PREFIX}ap://latedelivery@1.0.0#sha256deadbeef`),
        ).toBe('ap://latedelivery@1.0.0#sha256deadbeef');
        expect(
            templateUriFromReference(
                `${SHARED_MODEL_RELATIONSHIP_PREFIX}https%3A%2F%2Fmodels.accordproject.org%2Fm.cto`,
            ),
        ).toBe('https://models.accordproject.org/m.cto');
    });

    it('handles empty or missing fragments and invalid percent-escapes without throwing', () => {
        expect(templateUriFromReference(`${TEMPLATE_RELATIONSHIP_PREFIX}`)).toBe('');
        expect(templateUriFromReference('resource:org.accordproject.protocol@1.0.0.Template')).toBe('');
        expect(templateUriFromReference(`${TEMPLATE_RELATIONSHIP_PREFIX}100%off`)).toBe('100%off');
        expect(templateUriFromReference(`${TEMPLATE_RELATIONSHIP_PREFIX}%E0%A4%A`)).toBe('%E0%A4%A');
    });
});

describe('normalizeAgreementTemplateReference', () => {
    it.each([
        'http://templates.example/late.cta',
        'https://templates.accordproject.org/archives/late@1.0.0.cta',
        'ap://latedelivery@1.0.0#deadbeef',
    ])('wraps bare %s into an encodeURIComponent Template relationship', (bareUri) => {
        expect(normalizeAgreementTemplateReference(bareUri)).toBe(
            `${TEMPLATE_RELATIONSHIP_PREFIX}${encodeURIComponent(bareUri)}`,
        );
    });

    it('leaves existing resource relationships and non-matching schemes untouched', () => {
        const alreadyWrapped = `${TEMPLATE_RELATIONSHIP_PREFIX}https://templates.accordproject.org/late.cta`;
        expect(normalizeAgreementTemplateReference(alreadyWrapped)).toBe(alreadyWrapped);
        expect(normalizeAgreementTemplateReference('dan2')).toBe('dan2');
        expect(normalizeAgreementTemplateReference('ftp://example.com/template.cta')).toBe(
            'ftp://example.com/template.cta',
        );
        expect(normalizeAgreementTemplateReference('')).toBe('');
    });
});

describe('templateUriCandidates and sharedModelUriCandidates', () => {
    it('returns an empty list for null, undefined, or empty references', () => {
        expect(templateUriCandidates(null)).toEqual([]);
        expect(templateUriCandidates(undefined)).toEqual([]);
        expect(templateUriCandidates('')).toEqual([]);
        expect(sharedModelUriCandidates(null)).toEqual([]);
        expect(sharedModelUriCandidates(undefined)).toEqual([]);
        expect(sharedModelUriCandidates('')).toEqual([]);
    });

    it('deduplicates candidates for plain identifiers where encodings are identical', () => {
        expect(templateUriCandidates('dan2')).toEqual([
            'dan2',
            `${TEMPLATE_RELATIONSHIP_PREFIX}dan2`,
        ]);
        expect(sharedModelUriCandidates('sm-1')).toEqual([
            'sm-1',
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1`,
        ]);
    });

    it('emits bare, encodeURIComponent, and encodeURI variants in priority order for URLs', () => {
        const bareUrl = 'https://templates.accordproject.org/my template@1.0.0.cta';
        const expected = [
            bareUrl,
            `${TEMPLATE_RELATIONSHIP_PREFIX}${bareUrl}`,
            `${TEMPLATE_RELATIONSHIP_PREFIX}${encodeURIComponent(bareUrl)}`,
            `${TEMPLATE_RELATIONSHIP_PREFIX}${encodeURI(bareUrl)}`,
        ];
        expect(templateUriCandidates(bareUrl)).toEqual(expected);
        expect(sharedModelUriCandidates(bareUrl)).toEqual([
            bareUrl,
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${bareUrl}`,
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURIComponent(bareUrl)}`,
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}${encodeURI(bareUrl)}`,
        ]);
    });

    it('preserves exact spelling first and expands alternate forms for resource relationships', () => {
        const bare = 'ap://late@1.0.0#abc';
        const postSpelling = `${TEMPLATE_RELATIONSHIP_PREFIX}${encodeURIComponent(bare)}`;
        const putSpelling = `${TEMPLATE_RELATIONSHIP_PREFIX}${encodeURI(bare)}`;

        expect(templateUriCandidates(postSpelling)).toEqual([
            postSpelling,
            bare,
            putSpelling,
        ]);
        expect(templateUriCandidates(putSpelling)).toEqual([
            putSpelling,
            bare,
            postSpelling,
        ]);
    });

    it('keeps only the raw string when a resource relationship has an empty or missing fragment', () => {
        expect(templateUriCandidates(TEMPLATE_RELATIONSHIP_PREFIX)).toEqual([TEMPLATE_RELATIONSHIP_PREFIX]);
        expect(templateUriCandidates('resource:org.accordproject.protocol@1.0.0.Template')).toEqual([
            'resource:org.accordproject.protocol@1.0.0.Template',
        ]);
    });

    it('expands candidates safely when a resource relationship contains a literal percent sign', () => {
        const raw = `${SHARED_MODEL_RELATIONSHIP_PREFIX}100%off`;
        expect(sharedModelUriCandidates(raw)).toEqual([
            raw,
            '100%off',
            `${SHARED_MODEL_RELATIONSHIP_PREFIX}100%25off`,
        ]);
    });
});

describe('templateNeedsSharedModel', () => {
    it('returns true only when templateModel.model is nullish and sharedModel is non-blank', () => {
        expect(
            templateNeedsSharedModel({
                templateModel: { sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1` },
            }),
        ).toBe(true);
        expect(
            templateNeedsSharedModel({
                templateModel: { model: null, sharedModel: 'sm-1' },
            }),
        ).toBe(true);
    });

    it('returns false when inline model is present or sharedModel/templateModel is absent or invalid', () => {
        expect(templateNeedsSharedModel(null)).toBe(false);
        expect(templateNeedsSharedModel(undefined)).toBe(false);
        expect(templateNeedsSharedModel('not-an-object')).toBe(false);
        expect(templateNeedsSharedModel({})).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: null })).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: 'bad' })).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: { sharedModel: '' } })).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: { sharedModel: '   \t\n' } })).toBe(false);
        expect(templateNeedsSharedModel({ templateModel: { sharedModel: 123 } })).toBe(false);
        expect(
            templateNeedsSharedModel({
                templateModel: {
                    model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles: [] },
                    sharedModel: `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1`,
                },
            }),
        ).toBe(false);
    });
});

describe('matchAnyUri', () => {
    it('returns undefined when the candidate list is empty', () => {
        expect(matchAnyUri(Template.uri, [])).toBeUndefined();
    });

    it('builds an equality predicate for a single URI candidate', () => {
        const condition = matchAnyUri(Template.uri, ['dan2']);
        expect(condition).toBeDefined();
        const compiled = dialect.sqlToQuery(condition!);
        expect(compiled.sql).toBe('"Template"."uri" = $1');
        expect(compiled.params).toEqual(['dan2']);
    });

    it('builds an IN (...) predicate for multiple URI candidates', () => {
        const uris = ['sm-1', `${SHARED_MODEL_RELATIONSHIP_PREFIX}sm-1`];
        const condition = matchAnyUri(SharedModel.uri, uris);
        expect(condition).toBeDefined();
        const compiled = dialect.sqlToQuery(condition!);
        expect(compiled.sql).toBe('"SharedModel"."uri" in ($1, $2)');
        expect(compiled.params).toEqual(uris);

        const agreementCond = matchAnyUri(Agreement.template, ['a', 'b', 'c']);
        expect(dialect.sqlToQuery(agreementCond!).sql).toBe('"Agreement"."template" in ($1, $2, $3)');
    });
});
