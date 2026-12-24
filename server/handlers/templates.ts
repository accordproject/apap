import express from 'express'
import type { DbExecutor } from '../db/client';
import { Template, TemplateInsertSchema, } from '../db/schema';
import { buildCrudRouter, ValidationResult } from './crud';
import { concertoValidation } from './concertovalidation';
import { templateFromDatabase } from './templatebuilder';
import {
    createTemplate,
    createTemplateFromArchive,
    deleteTemplateByCondition,
    getTemplateByCondition,
    listTemplatesPaged,
    updateTemplateByCondition,
} from '../services/templateService';
import {
    DuplicateResourceError,
    InvalidPayloadError,
    ServiceError,
    TemplateDuplicateError,
} from '../services/errors';
import { asyncHandler } from '../middleware/errorHandler';
import { createLegacyPolicyContext } from '../services/policy';
import { templateToConcerto } from './concertoSerialization';
import { templateNeedsSharedModel } from '../services/templateUri';

const router = express.Router();

/**
 * Validates a template body against the Concerto schema and Cicero template compiler.
 * 
 * @param body - The request body containing template data to validate
 * @returns A ValidationResult indicating success or failure with error details
 * 
 * @example
 * const result = await templateValidation(req.body);
 * if (!result.success) return res.status(400).json(result.error);
 */
async function templateValidation(body:any, db?: DbExecutor) : Promise<ValidationResult> {
    try {
        const result = await concertoValidation('Template', body);

        // Return validation errors before attempting deserialization,
        // otherwise templateFromDatabase can throw and mask the real failure.
        if(!result.success) {
            return result;
        }

        const candidate = result.data ?? body;
        const template = templateNeedsSharedModel(candidate) && db
            ? await templateFromDatabase(candidate, db)
            : await templateFromDatabase(candidate);

        return {
            success: true,
            data: result.data
        }
    }
    catch (err: any) {
        if (err instanceof ServiceError) {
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

        }
    }
}

const crudRouter = buildCrudRouter({
    table: Template,
    typeName: 'Template',
    // ponytail: cast TemplateInsertSchema to any due to zod v3 -> v4 upgrade
    // depth-instantiation issue with drizzle-zod. Runtime unaffected.
    validateBody: { schema: TemplateInsertSchema as any, custom: (body, db) => templateValidation(body, db) },
    listService: (context, opts) => listTemplatesPaged(context, opts),
    getService: (context, id, condition) => getTemplateByCondition(context, id, condition),
    createService: async (context, data) => {
        try {
            return await createTemplate(context, data);
        } catch (err: unknown) {
            if (err instanceof TemplateDuplicateError) {
                throw new DuplicateResourceError('Template', err);
            }
            throw err;
        }
    },
    updateService: (context, id, condition, data) => updateTemplateByCondition(context, id, condition, data),
    deleteService: (context, id, condition) => deleteTemplateByCondition(context, id, condition),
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
