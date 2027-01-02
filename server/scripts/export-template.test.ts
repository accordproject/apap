import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deflateSync } from 'zlib';

// Builds a minimal valid 128x128 PNG buffer (cicero-core enforces 128x128 dimensions).
function create128x128Png(): Buffer {
    const crc32 = (buf: Buffer): number => {
        let crc = 0xffffffff;
        for (const byte of buf) {
            crc ^= byte;
            for (let i = 0; i < 8; i++) {
                crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
            }
        }
        return (crc ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(typeAndData), 0);
        return Buffer.concat([len, typeAndData, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(128, 0);
    ihdr.writeUInt32BE(128, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const rawScanlines = Buffer.alloc(128 * (1 + 128 * 3), 0);
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(rawScanlines)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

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

            const { logic: { codes, stateType } } = JSON.parse(readFileSync(destination, 'utf8'));
            expect(stateType).toBe('io.clause.latedeliveryandpenalty@0.1.0.LateDeliveryAndPenaltyState');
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
            expect(exported.logo).toEqual({
                $class: 'org.accordproject.protocol@1.0.0.Blob',
                ...logo,
            });
            expect(exported.keywords).toEqual(['test', 'metadata']);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);

    function writeMinimalTemplate(directory: string, packageExtras: Record<string, unknown> = {}) {
        const template = join(directory, 'template');
        for (const folder of ['model', 'text', 'logic']) {
            mkdirSync(join(template, folder), { recursive: true });
        }
        writeFileSync(join(template, 'package.json'), JSON.stringify({
            name: 'logo-test',
            version: '1.0.0',
            author: 'Test',
            license: 'Apache-2.0',
            description: 'A template for testing logo export normalization',
            accordproject: { runtime: 'typescript', template: 'clause', cicero: '^2.0.0' },
            ...packageExtras,
        }));
        writeFileSync(join(template, 'model/model.cto'),
            'namespace org.example.logotest@1.0.0\n\n@template\nconcept TemplateModel {\n  o String name\n}\n');
        writeFileSync(join(template, 'text/grammar.tem.md'), 'Hello {{name}}.\n');
        return template;
    }

    it('normalizes a data-URI package.json.logo string into a Concerto Blob', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = writeMinimalTemplate(directory, {
                logo: 'data:image/png;base64,iVBORw0KGgo=',
            });
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const exported = JSON.parse(readFileSync(destination, 'utf8'));
            expect(exported.logo).toEqual({
                $class: 'org.accordproject.protocol@1.0.0.Blob',
                base64: 'iVBORw0KGgo=',
                mimeType: 'image/png',
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);

    it('exports logo.png as an image/png Concerto Blob when package.json.logo is absent', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = writeMinimalTemplate(directory);
            // Valid 128x128 PNG bytes (cicero-core enforces PNG magic bytes and 128x128 dimensions).
            const pngBytes = create128x128Png();
            writeFileSync(join(template, 'logo.png'), pngBytes);
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const exported = JSON.parse(readFileSync(destination, 'utf8'));
            expect(exported.logo).toEqual({
                $class: 'org.accordproject.protocol@1.0.0.Blob',
                base64: pngBytes.toString('base64'),
                mimeType: 'image/png',
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);

    it('normalizes an invalid non-data-URI logo string to null', () => {
        const directory = mkdtempSync(join(tmpdir(), 'apap-export-template-'));
        try {
            const template = writeMinimalTemplate(directory, {
                logo: 'https://example.com/logo.png',
            });
            const destination = join(directory, 'template.json');

            execFileSync(process.execPath, [join(__dirname, 'export-template.js'), template, destination], {
                timeout: 30_000,
            });

            const exported = JSON.parse(readFileSync(destination, 'utf8'));
            expect(exported.logo).toBeNull();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 35_000);
});
