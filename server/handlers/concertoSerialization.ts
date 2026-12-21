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

import type { Agreement, SharedModel, Template } from '../db/schema';

type AgreementRow = typeof Agreement.$inferSelect;
type TemplateRow = typeof Template.$inferSelect;
type SharedModelRow = typeof SharedModel.$inferSelect;

/**
 * Converts a JSON value into a Concerto JSON scalar (which extends String).
 * If the value is already a string, it is returned directly to avoid double-encoding.
 * Otherwise, it is stringified with JSON.stringify.
 */
export function toJsonScalar(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    return JSON.stringify(value ?? {});
}

/**
 * Converts an Agreement database row into a model-valid Concerto Agreement representation.
 * Omits database-only fields (`id`, `templateHash`) and omits null/undefined optional fields.
 * Encodes `data` (and optional `state`) as Concerto JSON scalars (String).
 */
export function agreementToConcerto(row: AgreementRow): Record<string, unknown> {
    const payload: Record<string, unknown> = {
        $class: 'org.accordproject.protocol@1.0.0.Agreement',
        $identifier: row.uri,
        uri: row.uri,
        data: toJsonScalar(row.data),
        template: row.template,
        agreementStatus: row.agreementStatus,
    };

    if (row.state !== null && row.state !== undefined) {
        payload.state = toJsonScalar(row.state);
    }
    if (row.agreementParties !== null && row.agreementParties !== undefined) {
        payload.agreementParties = row.agreementParties;
    }
    if (row.signatures !== null && row.signatures !== undefined) {
        payload.signatures = row.signatures;
    }
    if (row.historyEntries !== null && row.historyEntries !== undefined) {
        payload.historyEntries = row.historyEntries;
    }
    if (row.attachments !== null && row.attachments !== undefined) {
        payload.attachments = row.attachments;
    }
    if (row.references !== null && row.references !== undefined) {
        payload.references = row.references;
    }
    if (row.metadata !== null && row.metadata !== undefined) {
        payload.metadata = row.metadata;
    }

    return payload;
}

function withProtocolClass(value: unknown, typeName: string): unknown {
    if (value && typeof value === 'object' && !Array.isArray(value) && !('$class' in value)) {
        return { $class: 'org.accordproject.protocol@1.0.0.' + typeName, ...value };
    }
    return value;
}

/**
 * Converts a Template database row into a model-valid Concerto Template representation.
 * Omits database-only fields (`id`, `hash`) and omits null/undefined optional fields.
 * Encodes optional `sampleRequest` as a Concerto JSON scalar (String).
 */
export function templateToConcerto(row: TemplateRow): Record<string, unknown> {
    // Archive-derived rows can contain untagged concrete concepts. Fill in the
    // required discriminators for the wire representation, including older rows.
    const templateModel = row.templateModel as {
        model?: { $class?: string; ctoFiles?: unknown[] };
    } | null | undefined;
    const model = templateModel?.model;
    const projectedModel = model?.$class === 'org.accordproject.protocol@1.0.0.CtoModel'
        && Array.isArray(model.ctoFiles)
        ? {
            ...templateModel,
            model: { ...model, ctoFiles: model.ctoFiles.map(file => withProtocolClass(file, 'CtoFile')) },
        }
        : templateModel;

    const payload: Record<string, unknown> = {
        $class: 'org.accordproject.protocol@1.0.0.Template',
        $identifier: row.uri,
        uri: row.uri,
        author: row.author,
        version: row.version,
        license: row.license,
        metadata: withProtocolClass(row.metadata, 'TemplateMetadata'),
        templateModel: withProtocolClass(projectedModel, 'TemplateModel'),
        text: withProtocolClass(row.text, 'Text'),
    };

    if (row.displayName !== null && row.displayName !== undefined) {
        payload.displayName = row.displayName;
    }
    if (row.description !== null && row.description !== undefined) {
        payload.description = row.description;
    }
    if (row.keywords !== null && row.keywords !== undefined) {
        payload.keywords = row.keywords;
    }
    if (row.logo !== null && row.logo !== undefined) {
        payload.logo = withProtocolClass(row.logo, 'Blob');
    }
    if (row.logic !== null && row.logic !== undefined) {
        const logic = row.logic as { codes?: unknown[] };
        const projectedLogic = Array.isArray(logic.codes)
            ? { ...logic, codes: logic.codes.map(code => withProtocolClass(code, 'Code')) }
            : logic;
        payload.logic = withProtocolClass(projectedLogic, 'Logic');
    }
    if (row.sampleRequest !== null && row.sampleRequest !== undefined) {
        payload.sampleRequest = toJsonScalar(row.sampleRequest);
    }

    return payload;
}

/**
 * Converts a SharedModel database row into a model-valid Concerto SharedModel
 * representation. `model` is a structure (`DomainModel`/`CtoModel`/`JsonModel`),
 * not a JSON scalar. CtoFile entries inside a CtoModel get their required
 * discriminator filled when missing, without mutating the row.
 */
export function sharedModelToConcerto(row: SharedModelRow): Record<string, unknown> {
    const model = row.model as {
        $class?: string;
        ctoFiles?: unknown[];
    } | null | undefined;
    const projectedModel = model?.$class === 'org.accordproject.protocol@1.0.0.CtoModel'
        && Array.isArray(model.ctoFiles)
        ? {
            ...model,
            ctoFiles: model.ctoFiles.map(file => withProtocolClass(file, 'CtoFile')),
        }
        : row.model;

    return {
        $class: 'org.accordproject.protocol@1.0.0.SharedModel',
        $identifier: row.uri,
        uri: row.uri,
        model: projectedModel,
    };
}
