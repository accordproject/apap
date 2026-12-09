import { MODEL } from '../db/schema';
import { ValidationResult } from './crud';
import { Factory, ModelManager, Serializer } from '@accordproject/concerto-core';

let DEFAULT_MODEL_MANAGER: ModelManager | undefined = undefined;
let defaultModelManagerPromise: Promise<ModelManager> | undefined = undefined;

async function getDefaultModelManager(): Promise<ModelManager> {
    if (DEFAULT_MODEL_MANAGER) {
        return DEFAULT_MODEL_MANAGER;
    }
    if (!defaultModelManagerPromise) {
        defaultModelManagerPromise = (async () => {
            // `strict` was removed in concerto-core 4.x; versioned namespaces are mandatory now.
            const manager = new ModelManager({ addMetamodel: true });
            manager.addCTOModel(Buffer.from(MODEL, 'base64').toString(), 'protocol.cto', true);
            await manager.updateExternalModels();
            DEFAULT_MODEL_MANAGER = manager;
            return manager;
        })().finally(() => {
            defaultModelManagerPromise = undefined;
        });
    }
    return defaultModelManagerPromise;
}

/**
 * Validates a request body against a specified Concerto model type using the ModelContextProtocol schema.
 * Stringifies the Agreement model's JSON-valued data and state fields before validation.
 * 
 * @param typeName - The name of the Concerto type to validate against
 * @param body - The object containing the payload to validate
 * @param modelManager - Optional custom ModelManager to use for validation. Defaults to DEFAULT_MODEL_MANAGER
 * @returns A ValidationResult indicating success or failure with error details
 * 
 * @example
 * const result = await concertoValidation('Agreement', req.body);
 * if (!result.success) return res.status(400).json(result.error);
 */
export async function concertoValidation(typeName: string, body: any, modelManager?: ModelManager): Promise<ValidationResult> {
    try {
        const activeModelManager = modelManager ?? await getDefaultModelManager();

        // The APAP Agreement model declares data and state as JSON scalars.
        // Template-defined request fields with these names may have other types.
        if (typeName === 'Agreement') {
            if (body.data) {
                body.data = JSON.stringify(body.data);
            }
            if (body.state) {
                body.state = JSON.stringify(body.state);
            }
        }

        const factory = new Factory(activeModelManager);
        const serializer = new Serializer(factory, activeModelManager);
        const instance = serializer.fromJSON({ $class: `org.accordproject.protocol@1.0.0.${typeName}`, ...body }, 
            { acceptResourcesForRelationships: false, validate: true, strictQualifiedDateTimes: true });
        
        return {
            success: true,
            data: serializer.toJSON(instance)
        }
    }
    catch (err) {
        console.log(err);
        return {
            success: false,
            error: {
                errors: [
                    {
                        message: err instanceof Error ? err.message : String(err),
                    }
                ]
            }

        }
    }
}
