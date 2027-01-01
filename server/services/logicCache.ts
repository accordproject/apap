import { createHash } from 'crypto';
// Must stay above template-engine, which crashes on load on Node 25 without it.
import './localStorageGuard';
import { TemplateArchiveProcessor } from '@accordproject/template-engine';

type ApTemplate = ConstructorParameters<typeof TemplateArchiveProcessor>[0];
type CompiledLogic = Awaited<ReturnType<TemplateArchiveProcessor['compileLogic']>>;

/** Compiled templates kept in memory; the least recently used is dropped first. */
export const MAX_CACHED_TEMPLATES = 50;

const cache = new Map<string, Promise<CompiledLogic>>();

/**
 * Identifies everything the compiler reads: the scripts, the models their types
 * are generated from, and the template's type. Using the content rather than the
 * template's URI means an edited template can never run its old logic.
 */
function compilationKey(template: ApTemplate): string {
    const models = template.getModelManager().getModelFiles(true)
        .map((file: any) => [file.getNamespace(), file.getDefinitions() ?? file.getAst()]);
    const scripts = template.getLogicManager().getScriptManager().getScriptsForTarget('typescript')
        .map((script: any) => [script.getIdentifier(), script.getContents()]);
    return createHash('sha256')
        .update(JSON.stringify([template.getTemplateModel().getFullyQualifiedName(), models, scripts]))
        .digest('hex');
}

/**
 * A `TemplateArchiveProcessor` that shares compiled logic between requests.
 *
 * Compiling a template's TypeScript takes hundreds of milliseconds of blocking
 * CPU time, and the engine does it on every `init` and `trigger`. Its own cache
 * lives on the processor, which this server creates anew for each request.
 *
 * Simultaneous requests share a compilation only while its entry is in the cache.
 * If enough other templates arrive to evict it first, the requests already
 * waiting still get its result, but the next one compiles the template again.
 * The cache doesn't limit how many different templates compile at once.
 *
 * Only the compiled source is shared. The logic still gets a new instance, and
 * its data, request and state are passed in, on every call.
 */
export class CachingTemplateProcessor extends TemplateArchiveProcessor {
    private readonly source: ApTemplate;

    constructor(template: ApTemplate) {
        super(template);
        this.source = template;
    }

    async compileLogic(): Promise<CompiledLogic> {
        const key = compilationKey(this.source);
        let compiled = cache.get(key);
        if (compiled) {
            // Re-inserting keeps the map in least-recently-used order.
            cache.delete(key);
        } else {
            // Storing the promise lets simultaneous requests share one compilation.
            compiled = super.compileLogic();
            const pending = compiled;
            pending.catch(() => {
                if (cache.get(key) === pending) cache.delete(key);
            });
        }
        cache.set(key, compiled);
        if (cache.size > MAX_CACHED_TEMPLATES) {
            cache.delete(cache.keys().next().value as string);
        }
        return compiled;
    }
}

/** Empties the cache, for tests. */
export function clearLogicCache(): void {
    cache.clear();
}
