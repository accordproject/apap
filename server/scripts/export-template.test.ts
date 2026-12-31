import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The project still pins Node 10 type definitions. The supported Node runtimes
// provide these filesystem methods.
const { cpSync, rmSync } = require('fs');

describe('export-template CLI', () => {
    it('keeps source files whose names begin with generated', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = join(directory, 'template');
            cpSync(join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'), template, {
                recursive: true,
            });
            const source = 'export const gracePeriod = 3;';
            writeFileSync(join(template, 'logic/generatedRules.ts'), source);
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const { logic: { codes } } = JSON.parse(readFileSync(destination, 'utf8'));
            expect(codes).toContainEqual(expect.objectContaining({
                id: 'logic/generatedRules.ts',
                type: 'TYPESCRIPT',
                value: source,
            }));
            expect(codes.some((code: { id: string }) => code.id.startsWith('logic/generated/'))).toBe(false);
            expect(codes.some((code: { id: string }) => code.id === 'logic/README.md')).toBe(false);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);

    it('exports a template with logic that does not import the runtime model', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = join(directory, 'template');
            for (const folder of ['model', 'text', 'logic']) {
                mkdirSync(join(template, folder), { recursive: true });
            }
            writeFileSync(join(template, 'package.json'), JSON.stringify({
                name: 'greeting',
                version: '1.0.0',
                author: 'Test',
                license: 'Apache-2.0',
                description: 'A template without the runtime model',
                accordproject: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            }));
            writeFileSync(join(template, 'model/model.cto'),
                'namespace org.example.greeting@1.0.0\n\n@template\nconcept TemplateModel {\n  o String name\n}\n');
            writeFileSync(join(template, 'text/grammar.tem.md'), 'Hello {{name}}.\n');
            const source = 'export function greet(name: string): string { return "Hello " + name; }';
            writeFileSync(join(template, 'logic/logic.ts'), source);
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const { logic } = JSON.parse(readFileSync(destination, 'utf8'));
            expect(logic.codes).toEqual([expect.objectContaining({ id: 'logic/logic.ts', value: source })]);
            expect(logic).not.toHaveProperty('stateType');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);

    it('preserves package logo and keywords metadata', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = join(directory, 'template');
            cpSync(join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'), template, {
                recursive: true,
            });
            const packageJsonPath = join(template, 'package.json');
            const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
            const logo = { base64: 'iVBORw0KGgo=', mimeType: 'image/png' };
            packageJson.logo = logo;
            packageJson.keywords = ['test', 'metadata'];
            writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const exported = JSON.parse(readFileSync(destination, 'utf8'));
            expect(exported.logo).toEqual(logo);
            expect(exported.keywords).toEqual(['test', 'metadata']);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);
});

describe('export-template sample requests', () => {
    it.each([
        { label: 'an object in package.json', packageRequest: { name: 'Ada', amount: 42 }, expected: '{"name":"Ada","amount":42}' },
        { label: 'a serialized request in package.json', packageRequest: '{"name":"Ada"}', expected: '{"name":"Ada"}' },
        { label: 'a false value in package.json', packageRequest: false, expected: 'false' },
        { label: 'zero in package.json', packageRequest: 0, expected: '0' },
        { label: 'an empty string in package.json', packageRequest: '', expected: '' },
        { label: 'a null value in package.json', packageRequest: null, expected: null },
        { label: 'request.json in preference to package.json', packageRequest: { name: 'Ada' }, fileRequest: '{"name":"Grace"}', expected: '{"name":"Grace"}' },
    ])('preserves $label', ({ packageRequest, fileRequest, expected }) => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-sample-'));
        try {
            const template = join(directory, 'template');
            cpSync(join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'), template, {
                recursive: true,
            });
            const packagePath = join(template, 'package.json');
            const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
            packageJson.sampleRequest = packageRequest;
            writeFileSync(packagePath, JSON.stringify(packageJson));
            const requestPath = join(template, 'request.json');
            rmSync(requestPath, { force: true });
            if (fileRequest !== undefined) writeFileSync(requestPath, fileRequest);

            const destination = join(directory, 'template.json');
            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });
            expect(JSON.parse(readFileSync(destination, 'utf8')).sampleRequest).toBe(expected);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);
});
