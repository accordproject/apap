import express from 'express'
import { DrizzleQueryError } from 'drizzle-orm';
import type { DbExecutor } from '../db/client';
import { Template, TemplateInsertSchema, } from '../db/schema';
import { buildCrudRouter, ValidationResult } from './crud';
import { concertoValidation } from './concertovalidation';
import { assertTemplateTextMatchesModel, templateFromDatabase } from './templatebuilder';
import {
    assertTemplateContentImmutable,
    assertTemplateNotInUse,
    createTemplateFromArchive,
    listTemplatesPaged,
} from '../services/templateService';
import { InvalidPayloadError, ServiceError } from '../services/errors';
import { asyncHandler } from '../middleware/errorHandler';
import { createLegacyPolicyContext } from '../services/policy';
import { templateToConcerto } from './concertoSerialization';
import { templateNeedsSharedModel, normalizeSharedModelReference } from '../services/templateUri';

const router = express.Router();

/**
 * Rewrites bare `http(s)://` and `ap://` `templateModel.sharedModel` references
 * into Concerto `resource:org.accordproject.protocol@1.0.0.SharedModel#...`
 * relationship URIs before Concerto validation runs.
 */
export function normalizeTemplateBodyReferences(body: any): any {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return body;
    }
    const templateModel = body.templateModel;
    if (!templateModel || typeof templateModel !== 'object' || Array.isArray(templateModel)) {
        return body;
    }
    if (typeof templateModel.sharedModel !== 'string') {
        return body;
    }
    const normalizedSharedModel = normalizeSharedModelReference(templateModel.sharedModel);
    if (normalizedSharedModel === templateModel.sharedModel) {
        return body;
    }
    return {
        ...body,
        templateModel: {
            ...templateModel,
            sharedModel: normalizedSharedModel,
        },
    };
}

/**
 * Validates a template body against the Concerto schema and Cicero template compiler.
 * 
 * @param body - The request body containing template data to validate
 * @param db - Database handle, used to resolve a shared model reference
 * @param method - HTTP method; the template text is only checked on POST
 * @returns A ValidationResult indicating success or failure with error details
 * 
 * @example
 * const result = await templateValidation(req.body);
 * if (!result.success) return res.status(400).json(result.error);
 */
async function templateValidation(
    body: any,
    db?: DbExecutor,
    method?: string
): Promise<ValidationResult> {
    try {
        const normalizedBody = normalizeTemplateBodyReferences(body);
        const result = await concertoValidation('Template', normalizedBody);

        // Return validation errors before attempting deserialization,
        // otherwise templateFromDatabase can throw and mask the real failure.
        if(!result.success) {
            return result;
        }

        const candidate = result.data ?? normalizedBody;
        const template = templateNeedsSharedModel(candidate) && db
            ? await templateFromDatabase(candidate, db)
            : await templateFromDatabase(candidate);
        // Template content cannot change on PUT, so only check it on creation.
        // Otherwise a template stored before this check could not be resent.
        if (method === 'POST') {
            assertTemplateTextMatchesModel(template);
        }

        // Validate the declared model type only when creating a template.
        // PUT requests retain their existing validation behaviour.
        if (method === 'POST') {
            const actualTypeName = template.getTemplateModel().getFullyQualifiedName();
            const declaredTypeName = candidate.templateModel?.typeName;

            if (declaredTypeName !== actualTypeName) {
                return {
                    success: false,
                    error: {
                        errors: [
                            {
                                message: `Template typeName "${declaredTypeName}" does not match the actual model type "${actualTypeName}".`
                            }
                        ]
                    }
                };
            }
        }

        return {
            success: true,
            data: result.data
        };
    }
    catch (err: any) {
        // Resolving templateModel.sharedModel queries the database. A failed query is
        // not a validation result: returning its message would show the client the SQL.
        if (err instanceof ServiceError || err instanceof DrizzleQueryError) {
            throw err;
        }
        console.log(err);
        return {
            success: false,
            error: {
                errors: [
                    {
                        message: err instanceof Error ? err.message : String(err)
                    }
                ]
            }
        };
    }
}

const crudRouter = buildCrudRouter({
    table: Template,
    typeName: 'Template',
    // ponytail: cast TemplateInsertSchema to any due to zod v3 -> v4 upgrade
    // depth-instantiation issue with drizzle-zod. Runtime unaffected.
    validateBody: {
    schema: TemplateInsertSchema as any,
    custom: (body, db, method) => templateValidation(body, db, method)
},
    // Templates are content-addressed (by `hash`, for auto-fetched ones) or
    // cited by `uri` (for directly-posted ones) — either way a template's
    // content is not supposed to change after creation. A new version is a
    // new template, not an edit in place. See templateService.ts.
    guardUpdate: (existing, body) => assertTemplateContentImmutable(existing, body),
    guardDelete: (existing, db) => assertTemplateNotInUse(existing, db),
    listService: (context, opts) => listTemplatesPaged(context, opts),
    transformResponse: templateToConcerto,
});

/**
 * @param req The Express request carrying a raw `.cta` archive as the body.
 * @param res The Express response used to return the created template or an error.
 * @return Resolves after the created template or an error response has been written.
 * @details Parses the uploaded archive with cicero-core, rejects it if the archive's
 * declared Cicero compatibility range doesn't cover the server's pinned cicero-core
 * version, and creates (or, on a matching content hash, returns the existing) Template.
 */
crudRouter.post('/archive',
    express.raw({ type: 'application/octet-stream', limit: '10mb' }),
    asyncHandler(async (req, res) => {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            throw new InvalidPayloadError('Missing .cta archive body');
        }
        const context = res.locals.policyContext ?? createLegacyPolicyContext(res.locals.db);
        const template = await createTemplateFromArchive(context, req.body);
        res.status(201).json(templateToConcerto(template));
    })
);

router.use('/', crudRouter);
export default router;
