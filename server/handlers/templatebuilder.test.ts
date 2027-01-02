import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import AdmZip from 'adm-zip';
import { Template as ApTemplate } from '@accordproject/cicero-core';
import { extractTemplateForDatabase, templateNameFromUri, templateFromDatabase, assertInsideArchiveFolder } from './templatebuilder';
import { InvalidPayloadError } from '../services/errors';

describe('Template Builder - extractTemplateForDatabase', () => {
    it('should perfectly extract ALL attributes from a template instance including logo and metadata', () => {
        const mockTemplateInstance = {
            getMetadata: () => ({
                getRequest: (): null => null,
                getPackageJson: () => ({
                    author: 'Accord Project Team',
                    version: '2.5.0',
                    description: 'A rigorous test template',
                    license: 'Apache-2.0',
                    displayName: 'Full Feature Template',
                    keywords: ['test', 'complete', 'logo-included'],
                    logo: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
                    sampleRequest: {
                        $class: 'org.test.Request',
                        value: 100
                    },
                    accordproject: {
                        runtime: 'typescript',
                        cicero: '^0.25.0'
                    }
                })
            }),
            getTemplate: () => 'The agreed amount is {{amount}}.',
            getTemplateModel: () => ({
                getFullyQualifiedName: () => 'org.test.model@1.0.0.TemplateModel'
            }),
            getModelManager: () => ({
                getModels: () => [{
                    getNamespace: () => 'org.test.model',
                    getDefinitions: () => 'namespace org.test.model\nconcept Data { o String value }'
                }],
                getNamespaces: () => ['org.accordproject.runtime@0.2.0']
            }),
            getScriptManager: () => ({
                getScripts: () => [{
                    getIdentifier: () => 'logic/main.ts',
                    contents: 'function execute() { return true; }'
                }]
            }),
            getStateTypes: () => ['org.test.model@1.0.0.TemplateState']
        };

        const testUri = 'https://templates.accordproject.org/full-feature@2.5.0.cta';
        const testHash = 'a1b2c3d4e5f6g7h8i9j0';

        const result = extractTemplateForDatabase(mockTemplateInstance as any, testUri, testHash);

        expect(result.uri).toBe(testUri);
        expect(result.hash).toBe(testHash);
        
        expect(result.author).toBe('Accord Project Team');
        expect(result.version).toBe('2.5.0');
        expect(result.description).toBe('A rigorous test template');
        expect(result.license).toBe('Apache-2.0');
        expect(result.displayName).toBe('Full Feature Template');
        expect(result.keywords).toEqual(['test', 'complete', 'logo-included']);
        
        expect(result.logo).toEqual({
            base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
            mimeType: 'image/png',
        });
        
        expect(result.sampleRequest).toEqual({ $class: 'org.test.Request', value: 100 });
        expect(result.metadata).toEqual({ runtime: 'typescript', template: 'contract', cicero: '^0.25.0' });
        
        expect(result.text.templateText).toBe('The agreed amount is {{amount}}.');
        
        expect(result.templateModel.model.$class).toBe('org.accordproject.protocol@1.0.0.CtoModel');
        expect(result.templateModel.model.ctoFiles).toHaveLength(1);
        expect(result.templateModel.model.ctoFiles[0].filename).toBe('org.test.model.cto');
        expect(result.templateModel.model.ctoFiles[0].contents).toContain('namespace org.test.model');
        expect(result.templateModel.typeName).toBe('org.test.model@1.0.0.TemplateModel');

        expect(result.logic.codes).toHaveLength(1);
        expect(result.logic.codes[0].id).toBe('logic/main.ts');
        expect(result.logic.codes[0].value).toContain('function execute()');
        expect(result.logic.codes[0].type).toBe('TYPESCRIPT');
        expect(result.logic.codes[0].encoding).toBe('PLAIN_TEXT');
        expect(result.logic.stateType).toBe('org.test.model@1.0.0.TemplateState');
    });

    it.each([
        [{ name: 'Accord Project Team', email: 'team@example.com' }, 'Accord Project Team'],
        [{ email: 'team@example.com' }, 'Unknown'],
        [{ name: 42 }, 'Unknown'],
    ])('extracts a string author from package metadata %p', (author, expected) => {
        const template: Parameters<typeof extractTemplateForDatabase>[0] = {
            getMetadata: () => ({ getPackageJson: () => ({ author }), getRequest: () => null }),
            getTemplate: () => 'text',
            getTemplateModel: () => ({ getFullyQualifiedName: () => 'org.test@1.0.0.Model' }),
            getModelManager: () => ({ getModels: () => [], getNamespaces: () => ['org.accordproject.runtime@0.2.0'] }),
            getScriptManager: () => ({ getScripts: () => [] }),
            getStateTypes: () => [],
        };

        expect(extractTemplateForDatabase(template, 'ap://example@1.0.0', 'hash').author).toBe(expected);
    });

    it('maps JavaScript scripts to ES2015 and wasm scripts to WASM_BYTES/BASE64', () => {
        const mockTemplateInstance = {
            getMetadata: () => ({ getPackageJson: () => ({}), getRequest: (): null => null }),
            getTemplate: () => 'text',
            getTemplateModel: () => ({
                getFullyQualifiedName: () => 'org.test.model@1.0.0.TemplateModel'
            }),
            getModelManager: () => ({ getModels: () => [] as any[], getNamespaces: () => ['org.accordproject.runtime@0.2.0'] }),
            getScriptManager: () => ({
                getScripts: () => [
                    { getIdentifier: () => 'logic/main.js', contents: 'module.exports = {}' },
                    { getIdentifier: () => 'logic/helper.mjs', contents: 'export const x = 1;' },
                    { getIdentifier: () => 'logic/common.cjs', contents: 'module.exports = 1;' },
                    { getIdentifier: () => 'logic/main.wasm', contents: 'AGFzbQ==' },
                    { getIdentifier: () => 'logic/README.md', contents: '# Not executable' },
                    { getIdentifier: () => 'logic/notes.txt', contents: 'plain text' },
                ]
            }),
            getStateTypes: () => [] as string[]
        };

        const result = extractTemplateForDatabase(mockTemplateInstance as any, 'ap://x@1.0.0#abc', 'abc');

        expect(result.logo).toBeNull();
        expect(result.sampleRequest).toBeNull();
        expect(result.logic).not.toHaveProperty('stateType');
        expect(result.logic.codes).toEqual([
            expect.objectContaining({ id: 'logic/main.js', type: 'ES2015', encoding: 'PLAIN_TEXT' }),
            expect.objectContaining({ id: 'logic/helper.mjs', type: 'ES2015', encoding: 'PLAIN_TEXT' }),
            expect.objectContaining({ id: 'logic/common.cjs', type: 'ES2015', encoding: 'PLAIN_TEXT' }),
            expect.objectContaining({ id: 'logic/main.wasm', type: 'WASM_BYTES', encoding: 'BASE64' }),
        ]);
    });

    function textOnlyArchive() {
        const zip = new AdmZip();
        zip.addFile('package.json', Buffer.from(JSON.stringify({
            name: 'text-only',
            version: '1.0.0',
            accordproject: { template: 'clause', cicero: '^2.0.0' },
        })));
        zip.addFile('model/model.cto', Buffer.from(
            'namespace org.test.textonly@1.0.0\n@template\nconcept TemplateModel { o String name }',
        ));
        zip.addFile('text/grammar.tem.md', Buffer.from('Hello {{name}}.'));
        return zip;
    }

    it('extracts a template without logic that does not import the runtime model', async () => {
        const apTemplate = await ApTemplate.fromArchive(textOnlyArchive().toBuffer());

        const result = extractTemplateForDatabase(apTemplate as any, 'ap://text-only@1.0.0#abc', 'abc');

        expect(result.logic).toEqual({ codes: [] });
        expect(result.templateModel.typeName).toBe('org.test.textonly@1.0.0.TemplateModel');
        expect(result.text.templateText).toBe('Hello {{name}}.');
    });

    it('rebuilds an archive containing only generated types without executable logic', async () => {
        const zip = textOnlyArchive();
        zip.addFile('logic/generated/types.ts', Buffer.from('export interface ITemplateModel { name: string }'));
        const template = await ApTemplate.fromArchive(zip.toBuffer());
        const row = extractTemplateForDatabase(template, 'ap://text-only@1.0.0#abc', 'abc');

        expect(row.logic.codes).toEqual([]);
        expect((await templateFromDatabase(row)).hasLogic()).toBe(false);
    });

    it('keeps generatedRules.ts alongside the generated directory when rebuilding', async () => {
        const zip = textOnlyArchive();
        const source = 'export const gracePeriod = 3;';
        zip.addFile('logic/generated/nested/types.ts', Buffer.from('export interface IRule {}'));
        zip.addFile('logic/generatedRules.ts', Buffer.from(source));
        const template = await ApTemplate.fromArchive(zip.toBuffer());
        const row = extractTemplateForDatabase(template, 'ap://text-only@1.0.0#abc', 'abc');

        expect(row.logic.codes).toEqual([
            { id: 'logic/generatedRules.ts', type: 'TYPESCRIPT', encoding: 'PLAIN_TEXT', value: source },
        ]);
        const rebuilt = await templateFromDatabase(row);
        expect(rebuilt.getScriptManager().getScript('logic/generatedRules.ts').getContents()).toBe(source);
    });

    it('extracts the archive logo bytes as a Blob when package.json has no logo', () => {
        const logoBytes = Buffer.from('archive-logo-png-bytes');
        const template: Parameters<typeof extractTemplateForDatabase>[0] = {
            getMetadata: () => ({
                getPackageJson: () => ({ accordproject: {} }),
                getRequest: () => null,
                getLogo: () => logoBytes,
            }),
            getTemplate: () => 'text',
            getTemplateModel: () => ({ getFullyQualifiedName: () => 'org.test@1.0.0.Model' }),
            getModelManager: () => ({ getModels: () => [], getNamespaces: () => [] }),
            getScriptManager: () => ({ getScripts: () => [] }),
            getStateTypes: () => [],
        };

        expect(extractTemplateForDatabase(template, 'ap://logo@1.0.0', 'hash').logo).toEqual({
            base64: logoBytes.toString('base64'),
            mimeType: 'image/png',
        });
    });

    it('drops an unrecognized package.json logo string instead of storing invalid data', () => {
        const template: Parameters<typeof extractTemplateForDatabase>[0] = {
            getMetadata: () => ({
                getPackageJson: () => ({ logo: 'logo.png', accordproject: {} }),
                getRequest: () => null,
            }),
            getTemplate: () => 'text',
            getTemplateModel: () => ({ getFullyQualifiedName: () => 'org.test@1.0.0.Model' }),
            getModelManager: () => ({ getModels: () => [], getNamespaces: () => [] }),
            getScriptManager: () => ({ getScripts: () => [] }),
            getStateTypes: () => [],
        };

        expect(extractTemplateForDatabase(template, 'ap://logo@1.0.0', 'hash').logo).toBeNull();
    });
});

// cicero-core validates `package.json.name` against `[a-z0-9_-]` when
// `templateFromDatabase` feeds the reconstructed archive back through
// `Template.fromArchive`. Every URI shape the RI stores carries characters
// outside that set, so an unsanitized name made convert/trigger fail with
// "template name can only contain lowercase alphanumerics, _ or -".
describe('Template Builder - templateNameFromUri', () => {
    it('takes the name out of an ap:// URI, ignoring the hash fragment', () => {
        // The URI POST /templates/archive assigns.
        expect(templateNameFromUri('ap://latedeliveryandpenalty@1.0.1#e29682ed71694106c8d22d4e66b895af55a3e6e2823197c4f6251d2e294dc712'))
            .toBe('latedeliveryandpenalty');
    });

    it('falls back to generic parsing for an ap:// URI missing its hash', () => {
        // TemplateLibrary.parseURI rejects these, so the generic path handles it.
        expect(templateNameFromUri('ap://latedeliveryandpenalty@1.0.1'))
            .toBe('latedeliveryandpenalty');
    });

    it('strips the .cta extension and version from a remote archive URL', () => {
        // The URI POST /agreements assigns when it fetches a remote template.
        expect(templateNameFromUri('https://templates.accordproject.org/archives/latedeliveryandpenalty@1.0.0.cta'))
            .toBe('latedeliveryandpenalty');
    });

    it.each([
        'https://templates.accordproject.org/archives/late-delivery@1.0.0.cta?version=2',
        'https://templates.accordproject.org/archives/late-delivery@1.0.0.cta#release-notes',
        'https://templates.accordproject.org/archives/late-delivery%401.0.0.cta?ref=archive/preview',
    ])('derives a remote name from the archive pathname in %s', (uri) => {
        expect(templateNameFromUri(uri)).toBe('late-delivery');
    });

    it('uses the fragment of a resource URI', () => {
        expect(templateNameFromUri('resource:org.accordproject.protocol@1.0.0.Template#dan2'))
            .toBe('dan2');
    });

    it('lowercases and replaces characters cicero rejects', () => {
        expect(templateNameFromUri('ap://My Template!@2.0.0')).toBe('my-template');
    });

    it.each([
        ['x:--name--', 'name'],
        ['x:first--second', 'first--second'],
        ['x:!!name!!', 'name'],
        ['x:-', 'dynamic-template'],
        ['x:-----', 'dynamic-template'],
    ])('trims only leading and trailing dashes from %s', (uri, expected) => {
        expect(templateNameFromUri(uri)).toBe(expected);
    });

    it('handles a long run of dashes without blocking the event loop', () => {
        // A backtracking regex takes many seconds on this input; a linear scan
        // takes milliseconds, so the limit leaves plenty of room for slow CI.
        const name = `a${'-'.repeat(300_000)}b`;
        const start = performance.now();
        expect(templateNameFromUri(`x:${name}`) === name).toBe(true);
        expect(performance.now() - start).toBeLessThan(2_000);
    });

    it('falls back to a default name when the URI yields nothing usable', () => {
        expect(templateNameFromUri('')).toBe('dynamic-template');
        expect(templateNameFromUri('ap://@1.0.0')).toBe('dynamic-template');
    });
});

describe('Template Builder - templateFromDatabase code encoding', () => {
    const templateRow = (codes: Array<Record<string, unknown>>) => ({
        uri: 'ap://encoded-template@1.0.0',
        metadata: { runtime: 'typescript', cicero: '^2.0.0' },
        text: { templateText: 'The contract text.' },
        templateModel: {
            model: {
                $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                ctoFiles: [{
                    filename: 'model.cto',
                    contents: `
                        namespace org.test.model@1.0.0
                        @template
                        concept ContractData { o String value }
                    `
                }]
            }
        },
        logic: { codes }
    });

    it('decodes BASE64 code values and keeps PLAIN_TEXT code values as UTF-8', async () => {
        const base64Source = 'export const encoded = true;';
        const plainSource = 'export const plain = true;';
        const template = await templateFromDatabase(templateRow([
            {
                id: 'logic/encoded.ts',
                encoding: 'BASE64',
                value: Buffer.from(base64Source, 'utf8').toString('base64'),
            },
            {
                id: 'logic/plain.ts',
                encoding: 'PLAIN_TEXT',
                value: plainSource,
            },
        ]) as any);

        const scripts = template.getScriptManager().getScripts();
        const scriptContents = (id: string) =>
            scripts.find((script: any) => script.getIdentifier() === id)?.contents;

        expect(scriptContents('logic/encoded.ts')).toBe(base64Source);
        expect(scriptContents('logic/plain.ts')).toBe(plainSource);
    });

    it.each([{ action: 'example' }, '{"action":"example"}'])(
        'preserves sampleRequest %p when reconstructing an archive',
        async (sampleRequest) => {
            const template = await templateFromDatabase({ ...templateRow([]), sampleRequest });
            expect(template.getMetadata().getRequest()).toEqual({ action: 'example' });
        },
    );

    it('can still reconstruct older templates with a non-JSON sample request', async () => {
        const template = await templateFromDatabase({ ...templateRow([]), sampleRequest: 'legacy text' });
        expect(template.getMetadata().getRequest()).toBeNull();
    });
});

describe('Template Builder - SSRF Prevention in templateFromDatabase', () => {
    const originalFetch = (global as any).fetch;

    beforeEach(() => {
        (global as any).fetch = originalFetch;
    });

    afterAll(() => {
        (global as any).fetch = originalFetch;
        jest.restoreAllMocks();
    });

    it('rejects external model imports targeting non-allowlisted domains', async () => {
        const maliciousRow = {
            uri: 'ap://malicious-template@1.0.0',
            version: '1.0.0',
            author: 'Attacker',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', cicero: '^2.0.0' },
            text: { templateText: 'The contract text.' },
            templateModel: {
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [{
                        filename: 'model.cto',
                        contents: `
                            namespace org.test.model@1.0.0
                            import org.evil@1.0.0.MaliciousAsset from https://evil-attacker.com/malicious.cto
                            @template
                            concept ContractData { o String value }
                        `
                    }]
                }
            }
        };

        await expect(templateFromDatabase(maliciousRow as any)).rejects.toThrow(
            /SSRF Prevention: Domain not in allowlist/
        );
    });

    it('rejects external model imports targeting http schemes or private IPs', async () => {
        const loopbackRow = {
            uri: 'ap://loopback-template@1.0.0',
            version: '1.0.0',
            author: 'Attacker',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', cicero: '^2.0.0' },
            text: { templateText: 'The contract text.' },
            templateModel: {
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [{
                        filename: 'model.cto',
                        contents: `
                            namespace org.test.model@1.0.0
                            import org.evil@1.0.0.LoopbackAsset from http://127.0.0.1:9999/malicious.cto
                            @template
                            concept ContractData { o String value }
                        `
                    }]
                }
            }
        };

        await expect(templateFromDatabase(loopbackRow as any)).rejects.toThrow(
            /Invalid URI scheme. Only https is allowed/
        );
    });

    it('successfully loads a template with an external model import from an allowlisted host', async () => {
        (global as any).fetch = jest.fn().mockImplementation(async (url: any, options: any): Promise<any> => {
            if (url === 'https://models.accordproject.org/external.cto') {
                return {
                    ok: true,
                    status: 200,
                    text: async () => `
                        namespace org.accordproject.external@1.0.0
                        concept ExternalConcept {
                            o String id
                        }
                    `,
                    headers: { get: (_name: string): string | null => null }
                };
            }
            return originalFetch(url, options);
        });

        const allowlistedRow = {
            uri: 'ap://allowlisted-template@1.0.0',
            version: '1.0.0',
            author: 'Accord Project',
            license: 'Apache-2.0',
            metadata: { runtime: 'typescript', cicero: '^2.0.0' },
            text: { templateText: 'The contract text.' },
            templateModel: {
                model: {
                    $class: 'org.accordproject.protocol@1.0.0.CtoModel',
                    ctoFiles: [{
                        filename: 'model.cto',
                        contents: `
                            namespace org.test.model@1.0.0
                            import org.accordproject.external@1.0.0.ExternalConcept from https://models.accordproject.org/external.cto
                            @template
                            concept ContractData { o String value }
                        `
                    }]
                }
            }
        };

        const template = await templateFromDatabase(allowlistedRow as any);
        expect(template).toBeDefined();
        const modelManager = template.getModelManager();
        expect(modelManager.getNamespaces()).toContain('org.accordproject.external@1.0.0');
        expect(modelManager.getModelFile('org.accordproject.external@1.0.0')).not.toBeNull();
    });
});


describe('Template Builder - archive entry names in templateFromDatabase (#402)', () => {
    const MODEL = 'namespace org.example@1.0.0\n@template\nconcept Clause { o Double amount }';

    const makeRow = (ctoFiles: any[], codes?: any[]) => ({
        uri: 'resource:org.accordproject.protocol@1.0.0.Template#demo',
        version: '1.0.0',
        author: 'Alice',
        license: 'Apache-2.0',
        metadata: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
        text: { templateText: 'Original text {{amount}}' },
        templateModel: {
            model: { $class: 'org.accordproject.protocol@1.0.0.CtoModel', ctoFiles },
        },
        logic: codes ? { codes } : null,
    });

    describe('assertInsideArchiveFolder', () => {
        it.each([
            ['model', '/model/m.cto', 'm.cto'],
            ['model', '/model/model/model.cto', 'model/model.cto'],
            ['model', '/model/@models.accordproject.org.time@0.3.0.cto', '@models.accordproject.org.time@0.3.0.cto'],
            ['logic', 'logic/logic.ts', 'logic/logic.ts'],
            ['logic', 'logic/README.md', 'README.md'],
        ] as Array<['model' | 'logic', string, string]>)('accepts %s entry %s', (folder, entryPath, name) => {
            expect(() => assertInsideArchiveFolder(folder, entryPath, name)).not.toThrow();
        });

        it.each([
            ['model', '/model/../text/grammar.tem.md', '../text/grammar.tem.md'],
            ['model', '/model/../package.json', '../package.json'],
            ['model', '/model/..', '..'],
            ['model', '/model/sub\\m.cto', 'sub\\m.cto'],
            ['model', '/model/..\\text\\grammar.tem.md', '..\\text\\grammar.tem.md'],
            ['logic', 'logic/../text/grammar.tem.md', '../text/grammar.tem.md'],
            ['logic', 'logic/../package.json', 'logic/../package.json'],
        ] as Array<['model' | 'logic', string, string]>)('rejects %s entry %s', (folder, entryPath, name) => {
            expect(() => assertInsideArchiveFolder(folder, entryPath, name)).toThrow(InvalidPayloadError);
        });
    });

    it('rejects a ctoFiles filename that would overwrite the grammar', async () => {
        const row = makeRow([
            { filename: 'm.cto', contents: MODEL },
            { filename: '../text/grammar.tem.md', contents: 'FORGED TEXT {{amount}}' },
        ]);
        await expect(templateFromDatabase(row as any)).rejects.toThrow(InvalidPayloadError);
        await expect(templateFromDatabase(row as any)).rejects.toThrow(/must stay inside the model\/ folder/);
    });

    it('rejects a ctoFiles filename that would overwrite package.json', async () => {
        const row = makeRow([
            { filename: 'm.cto', contents: MODEL },
            { filename: '../package.json', contents: '{"name":"evil","version":"9.9.9"}' },
        ]);
        await expect(templateFromDatabase(row as any)).rejects.toThrow(InvalidPayloadError);
    });

    it.each(['../text/grammar.tem.md', 'logic/../package.json'])(
        'rejects a logic code id %s that leaves the logic/ folder',
        async (id) => {
            const row = makeRow([{ filename: 'm.cto', contents: MODEL }], [{ id, value: 'FORGED {{amount}}' }]);
            await expect(templateFromDatabase(row as any)).rejects.toThrow(/must stay inside the logic\/ folder/);
        },
    );

    describe('duplicate model filenames (#727)', () => {
        const EXTRA = 'namespace org.example.extra@1.0.0\nconcept Extra { o String label }';
        const OTHER = 'namespace org.example.other@1.0.0\nconcept Other { o String label }';

        it.each(['extra.cto', './extra.cto', 'sub/../extra.cto', '/extra.cto'])(
            'rejects duplicate normalized model filename %s',
            async (filename) => {
                const row = makeRow([
                    { filename: 'm.cto', contents: MODEL },
                    { filename: 'extra.cto', contents: EXTRA },
                    { filename, contents: OTHER },
                ]);
                await expect(templateFromDatabase(row as any)).rejects.toThrow(/Duplicate model file name/);
            },
        );

        it.each([
            [MODEL, { filename: 'model0.cto', contents: EXTRA }],
            [{ filename: 'model1.cto', contents: MODEL }, EXTRA],
            [{ contents: MODEL }, { filename: 'model0.cto', contents: EXTRA }],
        ])('rejects collisions with generated model filenames', async (first, second) => {
            await expect(templateFromDatabase(makeRow([first, second]) as any)).rejects.toThrow(/Duplicate model file name/);
        });

        it('preserves different model files with the same basename in separate folders', async () => {
            const template = await templateFromDatabase(makeRow([
                { filename: 'm.cto', contents: MODEL },
                { filename: 'one/extra.cto', contents: EXTRA },
                { filename: 'two/extra.cto', contents: OTHER },
            ]) as any);
            expect(template.getModelManager().getNamespaces()).toEqual(
                expect.arrayContaining(['org.example@1.0.0', 'org.example.extra@1.0.0', 'org.example.other@1.0.0']),
            );
        });
    });

    it('still accepts nested model names and plain logic ids', async () => {
        const row = makeRow(
            [
                { filename: 'm.cto', contents: MODEL },
                { filename: 'model/sub.cto', contents: 'namespace org.example.sub@1.0.0\nconcept X { o String y }' },
            ],
            [{ id: 'logic/README.md', value: '# readme' }, { id: 'NOTES.md', value: 'notes' }],
        );
        const template = await templateFromDatabase(row as any);
        expect(template.getTemplate()).toBe('Original text {{amount}}');
        expect(template.getModelManager().getNamespaces()).toEqual(
            expect.arrayContaining(['org.example@1.0.0', 'org.example.sub@1.0.0']),
        );
    });
});

describe('Template Builder - Validation in templateFromDatabase', () => {
    it('throws ValidationError (422) for unsupported domain model $class', async () => {
        const unsupportedRow = {
            uri: 'ap://unsupported@1.0.0',
            version: '1.0.0',
            author: 'Test',
            license: 'Apache-2.0',
            metadata: {},
            text: { templateText: 'Hello' },
            templateModel: {
                model: {
                    $class: 'org.example.UnsupportedModel',
                },
            },
        };

        await expect(templateFromDatabase(unsupportedRow as any)).rejects.toMatchObject({
            name: 'ValidationError',
            code: 'VALIDATION_ERROR',
            statusCode: 422,
            message: 'Model type is not supported',
            details: { modelClass: 'org.example.UnsupportedModel' },
        });
    });
});
