import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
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
