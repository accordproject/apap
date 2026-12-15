import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import { extractTemplateForDatabase, templateNameFromUri, templateFromDatabase } from './templatebuilder';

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
                }]
            }),
            getScriptManager: () => ({
                getScripts: () => [{
                    getIdentifier: () => 'logic/main.ts',
                    contents: 'function execute() { return true; }'
                }]
            })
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
        
        expect(result.logo).toBe('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=');
        
        expect(result.sampleRequest).toEqual({ $class: 'org.test.Request', value: 100 });
        expect(result.metadata).toEqual({ runtime: 'typescript', cicero: '^0.25.0' });
        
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
    });

    it('maps JavaScript scripts to ES2015 and wasm scripts to WASM_BYTES/BASE64', () => {
        const mockTemplateInstance = {
            getMetadata: () => ({ getPackageJson: () => ({}), getRequest: (): null => null }),
            getTemplate: () => 'text',
            getTemplateModel: () => ({
                getFullyQualifiedName: () => 'org.test.model@1.0.0.TemplateModel'
            }),
            getModelManager: () => ({ getModels: () => [] as any[] }),
            getScriptManager: () => ({
                getScripts: () => [
                    { getIdentifier: () => 'logic/main.js', contents: 'module.exports = {}' },
                    { getIdentifier: () => 'logic/main.wasm', contents: 'AGFzbQ==' },
                ]
            })
        };

        const result = extractTemplateForDatabase(mockTemplateInstance as any, 'ap://x@1.0.0#abc', 'abc');

        expect(result.sampleRequest).toBeNull();
        expect(result.logic.codes).toEqual([
            expect.objectContaining({ id: 'logic/main.js', type: 'ES2015', encoding: 'PLAIN_TEXT' }),
            expect.objectContaining({ id: 'logic/main.wasm', type: 'WASM_BYTES', encoding: 'BASE64' }),
        ]);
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

    it('uses the fragment of a resource URI', () => {
        expect(templateNameFromUri('resource:org.accordproject.protocol@1.0.0.Template#dan2'))
            .toBe('dan2');
    });

    it('lowercases and replaces characters cicero rejects', () => {
        expect(templateNameFromUri('ap://My Template!@2.0.0')).toBe('my-template');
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
