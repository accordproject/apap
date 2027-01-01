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

    it('base64-encodes exact .wasm logic bytes without NUL characters', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = join(directory, 'template');
            cpSync(join(__dirname, '../test/archives/latedeliveryandpenalty-typescript'), template, {
                recursive: true,
            });
            const wasmBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff, 0xfe]);
            writeFileSync(join(template, 'logic/logic.wasm'), wasmBytes);
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const { logic: { codes } } = JSON.parse(readFileSync(destination, 'utf8'));
            const wasmCode = codes.find((code: { id: string }) => code.id === 'logic/logic.wasm');
            expect(wasmCode).toEqual({
                $class: 'org.accordproject.protocol@1.0.0.Code',
                id: 'logic/logic.wasm',
                type: 'WASM_BYTES',
                encoding: 'BASE64',
                value: wasmBytes.toString('base64'),
            });
            expect(wasmCode.value).not.toContain('\u0000');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);
});
