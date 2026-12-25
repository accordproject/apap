import './retrievers/allowlist';
import { MODEL } from '../db/schema';
import { ValidationResult } from './crud';
import { toJsonScalar } from './concertoSerialization';
import { Factory, ModelManager, Serializer } from '@accordproject/concerto-core';

/**
 * In-flight or completed initialization of the shared default ModelManager.
 * Kept as a promise so that concurrent callers share a single load and so that
 * a manager is never published before its external models have been loaded.
 */
let defaultModelManagerPromise: Promise<ModelManager> | undefined = undefined;

function createDefaultModelManager(): ModelManager {
    // `strict` was removed in concerto-core 4.x; versioned namespaces are mandatory now.
    const modelManager = new ModelManager({ addMetamodel: true });
    modelManager.addCTOModel(Buffer.from(MODEL, 'base64').toString(), 'protocol.cto', true);
    return modelManager;
}

/**
 * Returns the shared default ModelManager, loading it on first use.
 *
 * The protocol model imports models from models.accordproject.org, so the first
 * load performs network requests. A failed load rejects and is not cached: the
 * next call retries with a fresh ModelManager, because updateExternalModels()
 * mutates the instance in place and a partially loaded one cannot be repaired.
 *
 * @returns A promise for a fully loaded ModelManager
 */
export function getDefaultModelManager(): Promise<ModelManager> {
    if (defaultModelManagerPromise) {
        return defaultModelManagerPromise;
    }

    const pending = (async () => {
        const modelManager = createDefaultModelManager();
        await modelManager.updateExternalModels();
        return modelManager;
    })();
    defaultModelManagerPromise = pending;

    // Do not cache a rejected initialization: a transient model fetch failure
    // must not disable validation until the process is restarted.
    pending.catch(() => {
        if (defaultModelManagerPromise === pending) {
            defaultModelManagerPromise = undefined;
        }
    });

    return pending;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalizes an Agreement JSON scalar field (`data` or `state`) into a single-encoded
 * JSON object string. Plain objects are stringified once; existing string values are
 * parsed and preserved as-is so pre-serialized OpenAPI/round-trip payloads are not
 * double-encoded. Non-object JSON values (arrays, primitives, `"null"`) are rejected
 * because convert/terms/legal-context/trigger all require JSON objects.
 */
function normalizeAgreementJsonField(value: unknown, fieldName: string): string {
    if (typeof value === 'string') {
        let parsed: unknown;
        try {
            parsed = JSON.parse(value);
        } catch {
            throw new Error(`Invalid JSON string for Agreement.${fieldName}`);
        }
        if (!isPlainJsonObject(parsed)) {
            throw new Error(`Agreement.${fieldName} must deserialize to a JSON object`);
        }
        return value;
    }
    if (!isPlainJsonObject(value)) {
        throw new Error(`Agreement.${fieldName} must be a JSON object`);
    }
    return JSON.stringify(value);
}

/**
 * Validates a request body against a specified Concerto model type using the
 * ModelContextProtocol schema. Stringifies the Agreement model's JSON-valued
 * `data` and `state` fields, and the Template model's JSON-valued
 * `sampleRequest` field, before validation.
 *
 * @param typeName - The name of the Concerto type to validate against
 * @param body - The object containing the payload to validate
 * @param modelManager - Optional custom ModelManager to use for validation. When omitted, the shared default ModelManager is loaded.
 * @returns A ValidationResult indicating success or failure with error details
 *
 * The model manager is resolved before validation so that a failure to load the
 * default models surfaces as a server error rather than as an invalid request body.
 *
 * @example
 * const result = await concertoValidation('Agreement', req.body);
 * if (!result.success) return res.status(400).json(result.error);
 */
export async function concertoValidation(
    typeName: string,
    body: any,
    modelManager?: ModelManager
): Promise<ValidationResult> {
    const activeModelManager = modelManager ?? (await getDefaultModelManager());

    try {
        // The APAP Agreement model declares data and state as JSON scalars.
        // Template-defined request fields with these names may have other types.
        if (typeName === 'Agreement' && body && typeof body === 'object') {
            if (body.data) {
                body.data = normalizeAgreementJsonField(body.data, 'data');
            }
            if (body.state) {
                body.state = normalizeAgreementJsonField(body.state, 'state');
            }
        }

        // The APAP Template model declares sampleRequest as a JSON scalar.
        // Archive package.json can carry an object; normalize it the same way
        // templateToConcerto does on output, while preserving existing strings.
        if (typeName === 'Template' && body && typeof body === 'object') {
            if (body.sampleRequest !== null && body.sampleRequest !== undefined) {
                body.sampleRequest = toJsonScalar(body.sampleRequest);
            }
        }

        const factory = new Factory(activeModelManager);
        const serializer = new Serializer(factory, activeModelManager);
        const instance = serializer.fromJSON(
            { $class: `org.accordproject.protocol@1.0.0.${typeName}`, ...body },
            {
                acceptResourcesForRelationships: false,
                validate: true,
                strictQualifiedDateTimes: true,
            }
        );

        return {
            success: true,
            data: serializer.toJSON(instance),
        };
    } catch (err) {
        console.log(err);
        return {
            success: false,
            error: {
                errors: [
                    {
                        message: err instanceof Error ? err.message : String(err),
                    },
                ],
            },
        };
    }
}

/**
 * Validates a Concerto resource using its own fully qualified $class.
 * Unlike concertoValidation(), this does not assume the protocol namespace.
 */
export async function concertoResourceValidation(resource: any, modelManager: ModelManager): Promise<ValidationResult> {
    try {
        const factory = new Factory(modelManager);
        const serializer = new Serializer(factory, modelManager);

        const instance = serializer.fromJSON(resource, {
            acceptResourcesForRelationships: false,
            validate: true,
            strictQualifiedDateTimes: true,
        });

        return {
            success: true,
            data: serializer.toJSON(instance),
        };
    } catch (err) {
        return {
            success: false,
            error: {
                errors: [
                    {
                        message: err instanceof Error ? err.message : String(err),
                    },
                ],
            },
        };
    }
}
