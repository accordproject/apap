import express from 'express';
import { eq } from 'drizzle-orm';
import { SharedModel, SharedModelInsertSchema } from '../db/schema';
import { buildCrudRouter } from './crud';
import { concertoValidation } from './concertovalidation';
import { ModelManager } from '@accordproject/concerto-core';
import { FileDownloader } from '@accordproject/concerto-util';
import { HttpModelRetriever } from './retrievers/HttpModelRetriever';
import {
    assertAllowedUrl,
    ExternalModelBudget,
    getActiveExternalModelBudget,
    runWithExternalModelBudget,
} from './retrievers/allowlist';
import { asyncHandler } from '../middleware/errorHandler';
import { DuplicateResourceError, ExternalModelLimitError, InvalidPayloadError } from '../services/errors';
import {
    assertSharedModelContentImmutable,
    assertSharedModelNotInUse,
} from '../services/templateService';
import { uriStartsWithScheme } from '../services/templateUri';
import { sharedModelToConcerto } from './concertoSerialization';

const router = express.Router();

export class SecureFileLoader {
    private modelManager: ModelManager;
    private budget: ExternalModelBudget;

    constructor(modelManager: ModelManager, budget?: ExternalModelBudget) {
        this.modelManager = modelManager;
        this.budget = budget ?? getActiveExternalModelBudget() ?? new ExternalModelBudget();
    }

    accepts(url: string): boolean {
        return typeof url === 'string';
    }

    clear(): void {}

    async load(url: string, options: any): Promise<any> {
        try {
            assertAllowedUrl(url);
        } catch (e: any) {
            throw new Error(
                `SSRF Prevention: Transitive import domain or URL not allowed: ${url}. Details: ${e.message}`
            );
        }

        const retriever = new HttpModelRetriever();
        const ctoText = await retriever.fetchModel(url, this.budget);

        return this.modelManager.addCTOModel(ctoText, url, true);
    }
}

export const getExternalImports = (modelFile: any): Record<string, string> => {
    const ast = modelFile.getAst ? modelFile.getAst() : modelFile.ast;
    const imports: Record<string, string> = {};
    if (ast && ast.imports) {
        for (const imp of ast.imports) {
            if (imp.uri && typeof imp.uri === 'string') {
                imports[imp.namespace] = imp.uri;
            }
        }
    }
    return imports;
};

router.post('/', asyncHandler(async (req, res, next) => {
    const uri: unknown = req.body?.uri;
    if (uri !== undefined && uri !== null && typeof uri !== 'string') {
        throw new InvalidPayloadError('uri must be a string', { field: 'uri', receivedType: Array.isArray(uri) ? 'array' : typeof uri });
    }
    const retriever = new HttpModelRetriever();

    if (typeof uri === 'string' && uri && retriever.getURISchemes().some((scheme) => uriStartsWithScheme(uri, scheme, true))) {
        try {
            assertAllowedUrl(uri);
        } catch (error: any) {
            console.error(`[SharedModels Post Error]:`, error);
            return res.status(400).json({
                error: 'Failed to fetch or parse external model safely.',
                details: error.message
            });
        }

        // Check for an existing row after SSRF validation (so disallowed URLs
        // never probe DB existence) and before any outbound network fetch.
        if (res.locals.db) {
            const existing = await res.locals.db
                .select({ id: SharedModel.id })
                .from(SharedModel)
                .where(eq(SharedModel.uri, uri))
                .limit(1);
            if (existing.length > 0) {
                throw new DuplicateResourceError('SharedModel');
            }
        }

        const budget = new ExternalModelBudget();
        try {
            const ctoFiles = await runWithExternalModelBudget(budget, async () => {
                const ctoText = await retriever.fetchModel(uri, budget);

                const modelManager = new ModelManager({ addMetamodel: true });
                modelManager.addCTOModel(ctoText, 'external.cto', true);

                const fileDownloader = new FileDownloader(new SecureFileLoader(modelManager, budget), getExternalImports);
                await modelManager.updateExternalModels({}, fileDownloader);

                const namespaces = modelManager.getNamespaces();
                return namespaces
                    .map((ns: string) => modelManager.getModelFile(ns))
                    .filter((mf: any) => mf && !mf.isSystemModelFile() && typeof mf.getDefinitions?.() === 'string')
                    .map((mf: any) => ({
                        $class: 'org.accordproject.protocol@1.0.0.CtoFile',
                        filename: mf.getName ? mf.getName() : `${mf.getNamespace()}.cto`,
                        contents: mf.getDefinitions()
                    }));
            });

            req.body.model = {
                $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                ctoFiles: ctoFiles
            };
        } catch (error: any) {
            console.error(`[SharedModels Post Error]:`, error);
            if (budget.lastLimitError) {
                return res.status(budget.lastLimitError.statusCode).json(budget.lastLimitError.toJSON());
            }
            if (error instanceof ExternalModelLimitError) {
                return res.status(error.statusCode).json(error.toJSON());
            }
            return res.status(400).json({
                error: 'Failed to fetch or parse external model safely.',
                details: error.message
            });
        }
    }

    next();
}));

const crudRouter = buildCrudRouter({
    table: SharedModel,
    typeName: 'SharedModel',
    validateBody: { schema: SharedModelInsertSchema as any, custom: (body) => concertoValidation('SharedModel', body) },
    // Templates may reference a SharedModel via templateModel.sharedModel, so
    // SharedModels share Template's immutability and reference-integrity guards
    // to protect finalized agreements and LCP atrHash proofs.
    guardUpdate: (existing, body) => assertSharedModelContentImmutable(existing, body),
    guardDelete: (existing, db) => assertSharedModelNotInUse(existing, db),
    transformResponse: sharedModelToConcerto,
});

router.use('/', crudRouter);
export default router;
