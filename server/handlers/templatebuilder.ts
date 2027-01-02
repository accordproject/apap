import { Template as ApTemplate, TemplateLibrary } from '@accordproject/cicero-core';
import { CommonMarkTransformer } from '@accordproject/markdown-common';
import { TemplateMarkTransformer } from '@accordproject/template-engine';
import AdmZip from "adm-zip";
import path from 'path';
import type { DbExecutor } from '../db/client';
import { SharedModel, Template } from '../db/schema';
import { InvalidPayloadError, SharedModelNotFoundError, ValidationError } from '../services/errors';
import { matchAnyUri, sharedModelUriCandidates, templateUriFromReference } from '../services/templateUri';
import './retrievers/allowlist';
import { toJsonScalar } from './concertoSerialization';

interface ApModelFile {
    getNamespace?(): string;
    getDefinitions?(): string;
    definitions?: string;
    content?: string;
}

interface ApScript {
    getIdentifier(): string;
    contents: string;
}

interface ApTemplateMetadata {
    getPackageJson(): Record<string, any>;
    getRequest(): unknown;
    getLogo?(): Buffer | null;
}

interface ApTemplateInstance {
    getMetadata(): ApTemplateMetadata;
    getTemplate(): string | null;
    getTemplateModel(): {
        getFullyQualifiedName(): string;
    };
    getModelManager(): {
        getModels(): ApModelFile[];
        getNamespaces(): string[];
        getType?(fqn: string): {
            isAbstract?(): boolean;
            getAllSuperTypeDeclarations(): Array<{ getFullyQualifiedName(): string }>;
        };
    };
    getScriptManager(): {
        getScripts(): ApScript[];
    };
    getStateTypes(): string[];
}

const RUNTIME_STATE_BASE_RE = /^org\.accordproject\.runtime@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.State$/;

/**
 * Selects the template's most specific custom state type, mirroring
 * `mostSpecificRequestTypes` in `agreementService.ts`.
 *
 * `@accordproject/cicero-core`'s `Template.getStateTypes()` does not exclude
 * the generic runtime base class `org.accordproject.runtime@*.State`, so it
 * returns `[baseState, customState]` for stateful templates and `[baseState]`
 * for stateless templates that import the runtime model.
 */
function selectMostSpecificStateType(apTemplate: ApTemplateInstance): string | undefined {
    const stateTypes = apTemplate.getStateTypes();
    if (!Array.isArray(stateTypes) || stateTypes.length === 0) return undefined;

    const customStateTypes = stateTypes.filter((fqn) => !RUNTIME_STATE_BASE_RE.test(fqn));
    if (customStateTypes.length === 0) return undefined;

    const modelManager = apTemplate.getModelManager();
    if (typeof modelManager?.getType !== 'function') return customStateTypes[0];

    const concreteStateTypes = customStateTypes.filter((fqn) => {
        const decl = modelManager.getType!(fqn);
        return typeof decl?.isAbstract === 'function' ? !decl.isAbstract() : true;
    });
    if (concreteStateTypes.length === 0) return undefined;
    if (concreteStateTypes.length === 1) return concreteStateTypes[0];

    const extended = new Set(
        concreteStateTypes.flatMap((fqn) =>
            modelManager.getType!(fqn).getAllSuperTypeDeclarations().map((d) => d.getFullyQualifiedName()),
        ),
    );
    return concreteStateTypes.find((fqn) => !extended.has(fqn)) ?? concreteStateTypes[0];
}

/**
 * Removes leading and trailing dashes. A loop rather than `/^-+|-+$/g`, which
 * takes quadratic time on a long run of dashes in the middle of the value and
 * would block the event loop for every other request.
 */
function trimDashes(value: string): string {
    let start = 0;
    let end = value.length;
    while (start < end && value[start] === '-') start++;
    while (end > start && value[end - 1] === '-') end--;
    return value.slice(start, end);
}

/**
 * Derives a Cicero-legal template package name from a stored template URI.
 *
 * cicero-core only accepts `[a-z0-9_-]` in `package.json.name`, so the raw last
 * segment of a URI cannot be used as-is: every URI shape the RI stores carries
 * characters cicero rejects — `ap://latedeliveryandpenalty@1.0.1#<hash>` (the
 * URI `POST /templates/archive` assigns) keeps its scheme, `@version` and hash
 * fragment, and
 * `https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta`
 * (the URI `POST /agreements` assigns when it fetches a remote archive) keeps
 * `@1.0.0` after the `.cta` is stripped. Feeding either back through
 * `Template.fromArchive` threw `template name can only contain lowercase
 * alphanumerics, _ or -`, which broke every convert/trigger call on such a row.
 *
 * @param uri - The template row's URI
 * @returns A name safe to write into the reconstructed archive's package.json
 */
export function templateNameFromUri(uri: string): string {
    const fallback = 'dynamic-template';
    if (!uri) {
        return fallback;
    }

    const sanitize = (value: string) =>
        trimDashes(value.toLowerCase().replace(/[^a-z0-9_-]/g, '-'));

    // An `ap://` URI's fragment is the archive's content hash, not its name, so
    // it is the one shape where the fragment must be ignored. Let cicero parse
    // it rather than second-guessing the syntax it defines.
    if (TemplateLibrary.acceptsURI(uri)) {
        try {
            const { templateName } = TemplateLibrary.parseURI(uri) as { templateName: string };
            return sanitize(templateName) || fallback;
        } catch (err) {
            // Malformed `ap://` URI — fall through to the generic handling.
        }
    }

    // Keep the legacy fallback for resource identifiers and malformed URIs.
    let name = uri.includes('#')
        ? uri.split('#').pop() || ''
        : uri.split('/').pop() || '';

    if (/^https?:\/\//i.test(uri)) {
        try {
            name = new URL(uri).pathname.split('/').pop() || '';
            name = decodeURIComponent(name);
        } catch {
            // Keep the raw segment when it contains an invalid percent escape.
        }
    }

    name = name.replace(/\.cta$/i, '');
    name = name.replace(/^[a-z][a-z0-9+.\-]*:/i, '');
    // Drop a trailing `@version`, keeping npm-style scopes (`@scope/name` has
    // already lost its scope to the path split above).
    name = name.replace(/@[^@]*$/, '');

    return sanitize(name) || fallback;
}

/** Returns `templateText`, or the markdown for `templateMark` when only that is given. */
export function grammarFromText(text: Record<string, any> | null | undefined): string {
    if (!text) return '';
    if (typeof text.templateText === 'string' && text.templateText.length > 0) {
        return text.templateText;
    }
    const templateMark = text.templateMark;
    if (templateMark === undefined || templateMark === null) {
        return '';
    }
    try {
        return new CommonMarkTransformer().toMarkdown(templateMark);
    } catch (err: any) {
        throw new InvalidPayloadError('text.templateMark is not a valid CommonMark document', {
            field: 'text.templateMark',
            reason: err?.message ?? String(err),
        });
    }
}

/**
 * Checks that a model or logic file name from a template row stays inside its
 * folder in the rebuilt archive. AdmZip normalises entry names, so a name like
 * `../text/grammar.tem.md` would otherwise replace another archive entry.
 * Subfolders inside the folder (e.g. `model/model.cto`) are allowed.
 *
 * @param folder - The archive folder the file must stay in
 * @param entryPath - The archive path that will be passed to `zip.addFile`
 * @param name - The file name or code id as stored in the row
 * @throws {InvalidPayloadError} If the path leaves the folder or uses backslashes
 */
export function assertInsideArchiveFolder(folder: 'model' | 'logic', entryPath: string, name: string): void {
    const resolved = path.posix.normalize(entryPath.replace(/^\/+/, ''));
    if (name.includes('\\') || !resolved.startsWith(`${folder}/`)) {
        throw new InvalidPayloadError(
            `Invalid ${folder} file name "${name}": it must stay inside the ${folder}/ folder`,
            { folder, name },
        );
    }
}

async function resolveSharedModelDomainModel(
    dbExecutor: DbExecutor,
    sharedModelRef: string,
): Promise<Record<string, any> | undefined> {
    const bareUri = templateUriFromReference(sharedModelRef) || sharedModelRef;
    const lookupUris = sharedModelUriCandidates(sharedModelRef);
    const whereCondition = matchAnyUri(SharedModel.uri, lookupUris);
    if (!whereCondition) {
        throw new SharedModelNotFoundError(bareUri);
    }

    const found = await dbExecutor
        .select()
        .from(SharedModel)
        .where(whereCondition)
        .limit(lookupUris.length);

    if (found.length === 0) {
        throw new SharedModelNotFoundError(bareUri);
    }

    const sharedModelRow = found.length === 1
        ? found[0]
        : lookupUris
            .map((uri) => found.find((row) => row.uri === uri))
            .find((row): row is NonNullable<typeof row> => row !== undefined) ?? found[0];

    return sharedModelRow.model as Record<string, any> | undefined;
}

/**
 * Loads a template archive that was rebuilt from a stored row.
 *
 * Rows from an archive already hold every model the template imports, so load those
 * first. Loading online downloads each imported model again, twice, and cicero-core
 * doesn't await the second download: if it fails, the unhandled rejection stops the
 * process (accordproject/template-archive#978).
 *
 * A row created through POST /templates may leave out the models it imports from a URL.
 * Those still have to be downloaded, through the allowlist.
 */
async function loadRebuiltTemplate(archive: Buffer): Promise<ApTemplate> {
    try {
        return await ApTemplate.fromArchive(archive, { offline: true });
    } catch {
        // Also reached for an invalid template, which then fails with the same error as before.
        return ApTemplate.fromArchive(archive);
    }
}

/**
 * Reconstructs a Cicero Template instance from a database template record by creating
 * an in-memory zip archive containing the template's package.json, grammar, models, and logic.
 * 
 * @param db - The database template record containing the template's files and metadata
 * @param dbExecutor - Optional database handle used to resolve `templateModel.sharedModel` when inline `model` is omitted
 * @returns A Promise that resolves to the reconstructed Cicero Template instance
 * @throws {ValidationError} If the domain model type is missing or not supported
 * @throws {SharedModelNotFoundError} If a referenced `SharedModel` does not exist
 * 
 * @example
 * const template = await templateFromDatabase(templateRow);
 */
export async function templateFromDatabase(db: typeof Template | any, dbExecutor?: DbExecutor): Promise<ApTemplate> {
    const zip = new AdmZip();
    
    const uriString = db.uri ? db.uri.toString() : '';
    const templateName = templateNameFromUri(uriString);

    const packageJson = {
        name: templateName,
        version: db.version || '1.0.0',
        author: db.author || 'Unknown',
        license: db.license || 'Unknown',
        description: db.description || '',
        accordproject: db.metadata || {}
    };
    
    zip.addFile("package.json", Buffer.from(JSON.stringify(packageJson), 'utf8'));

    if (db.sampleRequest != null) {
        let requestJson: string | undefined = toJsonScalar(db.sampleRequest);
        try {
            JSON.parse(requestJson);
        } catch {
            // Older rows could carry non-JSON strings in this optional field.
            requestJson = undefined;
        }
        if (requestJson !== undefined) {
            zip.addFile('request.json', Buffer.from(requestJson, 'utf8'));
        }
    }

    const text: Record<string, any> = db.text;
    zip.addFile("/text/grammar.tem.md", Buffer.from(grammarFromText(text), 'utf8'));
    
    const templateModel = db.templateModel as Record<string, any> | null | undefined;
    let domainModel: Record<string, any> | undefined = templateModel?.model ?? undefined;

    if (domainModel == null && typeof templateModel?.sharedModel === 'string' && templateModel.sharedModel.trim().length > 0) {
        if (!dbExecutor) {
            throw new ValidationError('SharedModel reference requires a database connection to resolve', {
                sharedModel: templateModel.sharedModel,
            });
        }
        domainModel = await resolveSharedModelDomainModel(dbExecutor, templateModel.sharedModel);
    }

    if (domainModel?.$class === 'org.accordproject.protocol@1.0.0.CtoModel') {
        if (!Array.isArray(domainModel.ctoFiles)) {
            throw new ValidationError('Model type is not supported', {
                modelClass: domainModel.$class,
            });
        }
        domainModel.ctoFiles.forEach((data: any, index: number) => {
            const file = typeof data === 'string' ? { contents: data } : data;
            const filename = file.filename || `model${index}.cto`;
            const entryPath = `/model/${filename}`;
            assertInsideArchiveFolder('model', entryPath, filename);
            const normalizedPath = path.posix.normalize(entryPath).slice(1);
            if (zip.getEntry(normalizedPath)) {
                throw new InvalidPayloadError(`Duplicate model file name "${filename}"`, { filename });
            }
            zip.addFile(normalizedPath, Buffer.from(file.contents || '', 'utf8'));
        });
    } else {
        throw new ValidationError('Model type is not supported', {
            modelClass: domainModel?.$class,
        });
    }

    const logic: Record<string, any> = db.logic;
    if (logic && Array.isArray(logic.codes)) {
        logic.codes.forEach((code: any) => {
            if (!code || typeof code.id !== 'string' || code.id.length === 0) {
                throw new InvalidPayloadError('Logic code entry must have a non-empty string id');
            }
            const filePath = code.id.startsWith('logic/') ? code.id : `logic/${code.id}`;
            assertInsideArchiveFolder('logic', filePath, code.id);
            const contents = code.encoding === 'BASE64'
                ? Buffer.from(code.value || '', 'base64')
                : Buffer.from(code.value || '', 'utf8');
            zip.addFile(filePath, contents);
        });
    }

    const buffer = zip.toBuffer();
    return loadRebuiltTemplate(buffer);
}

/**
 * Checks that the template text parses against the template's own model, so a
 * field the model does not have is rejected when the template is created
 * rather than on every later conversion. Formula code inside `{{% %}}` is not
 * compiled here.
 *
 * Kept out of `templateFromDatabase` because convert and trigger also call it,
 * and stored templates must keep loading.
 *
 * @throws InvalidPayloadError if the text cannot be parsed against the model
 */
export function assertTemplateTextMatchesModel(apTemplate: ApTemplate): void {
    // Same kind mapping as template-engine's TemplateArchiveProcessor.draft().
    const templateKind = apTemplate.getMetadata().getTemplateType() !== 0 ? 'clause' : 'contract';
    try {
        new TemplateMarkTransformer().fromMarkdownTemplate(
            { content: apTemplate.getTemplate() },
            apTemplate.getModelManager(),
            templateKind,
        );
    } catch (err: any) {
        throw new InvalidPayloadError('Template text could not be parsed against the template model', {
            reason: err?.message ?? String(err),
        });
    }
}

/**
 * Maps a template script identifier to the protocol model's `CodeType`, or
 * returns `undefined` for non-script files (such as `logic/README.md`) that
 * cicero-core loads because its `logic/` glob matches every file in the folder.
 */
function codeTypeForScript(identifier: string): 'TYPESCRIPT' | 'ES2015' | 'WASM_BYTES' | undefined {
    const lower = identifier.toLowerCase();
    if (lower.endsWith('.ts')) return 'TYPESCRIPT';
    if (lower.endsWith('.wasm')) return 'WASM_BYTES';
    if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'ES2015';
    return undefined;
}

// The namespace cicero-core looks State types up in.
const RUNTIME_NAMESPACE = 'org.accordproject.runtime@0.2.0';

/**
 * Returns the template's state type, or `undefined` when it has none. A template
 * without logic does not need to import the runtime model, and cicero-core's
 * `getStateTypes()` throws when that model is missing.
 */
function stateTypeOf(apTemplate: ApTemplateInstance): string | undefined {
    if (!apTemplate.getModelManager().getNamespaces().includes(RUNTIME_NAMESPACE)) {
        return undefined;
    }
    return selectMostSpecificStateType(apTemplate);
}

/**
 * Converts archive logo metadata into the `Blob` shape required by the
 * Template protocol model. Cicero exposes a `logo.png` archive entry through
 * `metadata.getLogo()`; older/fixture package.json files may instead carry a
 * data-URI string (or an already-shaped Blob object).
 */
function extractTemplateLogo(
    metadata: ApTemplateMetadata,
    packageJson: Record<string, any>,
): { base64: string; mimeType: string } | null {
    const archiveLogo = metadata.getLogo?.();
    if (Buffer.isBuffer(archiveLogo) && archiveLogo.length > 0) {
        return { base64: archiveLogo.toString('base64'), mimeType: 'image/png' };
    }

    const logo = packageJson.logo;
    if (typeof logo === 'string') {
        const match = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(logo);
        return match ? { base64: match[2], mimeType: match[1] } : null;
    }
    if (logo && typeof logo === 'object' && !Array.isArray(logo)) {
        const { base64, mimeType } = logo as Record<string, unknown>;
        if (typeof base64 === 'string' && typeof mimeType === 'string') {
            return { base64, mimeType };
        }
    }
    return null;
}

/**
 * Extracts and structures template components (metadata, text, logic, models) from
 * a Cicero/Accord Project Template instance to prepare it for database storage.
 * 
 * @param apTemplate - The Cicero/Accord Project template instance to extract from
 * @param uri - The identifier URI of the template
 * @param hash - The cryptographic hash of the template archive
 * @returns An object formatted for insertion into the database table
 * 
 * @example
 * const newDbTemplateRow = extractTemplateForDatabase(apTemplate, templateUri, currentHash);
 */
export function extractTemplateForDatabase(apTemplate: ApTemplateInstance, uri: string, hash: string) {
    const metadata = apTemplate.getMetadata();
    const packageJson = metadata.getPackageJson();
    const accordproject = packageJson.accordproject || {};
    const author = typeof packageJson.author === 'string'
        ? packageJson.author
        : packageJson.author?.name;
    const request = metadata.getRequest();
    const templateText = apTemplate.getTemplate() || '';
    const logo = extractTemplateLogo(metadata, packageJson);

    const ctoFiles = apTemplate.getModelManager().getModels().map((file: ApModelFile, index: number) => {
        let filename = `model${index}.cto`; 
        
        if (typeof file.getNamespace === 'function' && file.getNamespace()) {
            filename = `${file.getNamespace()}.cto`;
        }
        
        let contents = '';
        if (typeof file.getDefinitions === 'function') {
            contents = file.getDefinitions() || '';
        } else {
            contents = file.definitions || file.content || '';
        }
        return { filename, contents };
    });

    const logicCodes = apTemplate.getScriptManager().getScripts().flatMap((file: ApScript) => {
        const id = file.getIdentifier();
        const type = codeTypeForScript(id);
        if (!type) return [];
        return [{
            id,
            // protocol.cto's Code concept requires both fields; the archive
            // paths never set them, which made the stored row fail Concerto
            // validation. Script contents arrive as source text.
            type,
            encoding: type === 'WASM_BYTES' ? 'BASE64' : 'PLAIN_TEXT',
            value: file.contents || ''
        }];
    });
    const stateType = stateTypeOf(apTemplate);
    
    return {
        uri: uri,
        hash: hash,
        author: typeof author === 'string' && author.trim() ? author : 'Unknown',
        version: packageJson.version || '1.0.0',
        description: packageJson.description || '',
        license: packageJson.license || 'Unknown',
        displayName: packageJson.displayName || null,
        keywords: packageJson.keywords || null,
        logo,
        // Cicero reads request.json separately from package.json. Concerto's
        // JSON scalar expects serialized JSON.
        sampleRequest: request == null
            ? (packageJson.sampleRequest || null)
            : JSON.stringify(request),
        // Cicero supplies these defaults when loading the template. APAP's
        // TemplateMetadata requires both values in the stored representation.
        metadata: {
            ...accordproject,
            runtime: accordproject.runtime || 'typescript',
            template: accordproject.template || 'contract',
        },
        templateModel: { 
            // TemplateModel.typeName is required by the protocol model. It was
            // previously omitted, so archive- and externally-fetched rows
            // served JSON that failed Concerto validation.
            typeName: apTemplate.getTemplateModel().getFullyQualifiedName(),
            model: { 
                $class: 'org.accordproject.protocol@1.0.0.CtoModel', 
                ctoFiles: ctoFiles 
            } 
        },
        text: { templateText: templateText },
        logic: stateType ? { stateType, codes: logicCodes } : { codes: logicCodes }
    };
}
